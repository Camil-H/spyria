import { afterAll, beforeEach, expect, test } from 'bun:test'
import {
  isWorkspaceLinkUnspent,
  revokeWorkspaceLink,
  spendWorkspaceLink,
  workspaceLinkKeyOf,
} from '../auth/workspace-links.ts'
import { startJobWorker } from '../job-worker.ts'
import {
  acme,
  addWorkspaceWithAdmin,
  alice,
  globex,
  openSharedTestApp,
  rejectionOf,
  succeeded,
  testAuthSettings,
  waitFor,
} from '../testing/testing.ts'
import { operatorSignatureOf } from './operator-requests.ts'

const { database, app, llmGateway, resultOf } = await openSharedTestApp()
const worker = startJobWorker(database, {
  pollIntervalMilliseconds: 5,
  retryDelayMilliseconds: 50,
  cleanupRetryDelayMilliseconds: 50,
  maximumCleanupRetryDelayMilliseconds: 200,
  cleanupPollMilliseconds: 20,
  failedCleanupRetryMilliseconds: 50,
  llmGateway,
})
afterAll(() => worker.stop())
beforeEach(async () => {
  await openSharedTestApp()
})

const operatorKey = workspaceLinkKeyOf(testAuthSettings.tokenSecret)
const weekMilliseconds = 7 * 24 * 60 * 60 * 1000
const wayne = 'workspace-wayne'
type Signing = { key?: string; signedAt?: number }

const authorizationOf = (
  method: string,
  path: string,
  body: string,
  { key = operatorKey, signedAt = Date.now() }: Signing,
) => {
  const timestamp = Math.floor(signedAt / 1000)
  return `Spyria-Operator ${timestamp}.${operatorSignatureOf(key, { method, pathAndQuery: path, body }, timestamp)}`
}
const asOperator = (method: 'GET' | 'POST', path: string, body?: object, signing: Signing = {}) => {
  const text = body === undefined ? '' : JSON.stringify(body)
  return app.request(path, {
    method,
    headers: { authorization: authorizationOf(method, path, text, signing), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: text }),
  })
}
const claimDomain = async (workspaceId: string, domain: string, { isVerified = true } = {}) => {
  await database.$client`
    insert into workspace_sso (workspace_id, preset, issuer, client_id, encrypted_client_secret, updated_at)
    values (${workspaceId}, 'oidc', 'https://idp.example.com', 'spyria', 'sealed', now()) on conflict do nothing`
  await database.$client`
    insert into domain_claims (workspace_id, domain, token, created_at, verified_at)
    values (${workspaceId}, ${domain}, 'claim-token', now(), ${isVerified ? new Date().toISOString() : null}::timestamptz)`
}
const claimedDomainsOf = async (workspaceId: string) =>
  (
    await database.$client<{ domain: string }[]>`
      select domain from domain_claims where workspace_id = ${workspaceId} order by domain`
  ).map(({ domain }) => domain)
const isDeleted = async (workspaceId: string) =>
  (
    await database.$client<{ isDeleted: boolean }[]>`
      select deleted_at is not null as "isDeleted" from workspaces where workspace_id = ${workspaceId}`
  )[0]?.isDeleted
const rowCountsOf = async (workspaceId: string) =>
  Object.fromEntries(
    await Promise.all(
      (
        await database.$client<{ table: string }[]>`
          select table_name as table from information_schema.columns
          where table_schema = current_schema() and column_name = 'workspace_id' order by table_name`
      ).map(async ({ table }) => {
        const [{ count = 0 } = {}] = await database.$client<{ count: number }[]>`
          select count(*)::int as count from ${database.$client(table)} where workspace_id = ${workspaceId}`
        return [table, count] as const
      }),
    ),
  )
const addWayneWithChatAndFile = async () => {
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  expect(
    await resultOf({ workspaceId: wayne, userId: alice }, 'workspace.createChat', {
      workspaceId: wayne,
      id: `chat-${crypto.randomUUID()}`,
      name: 'General',
      type: 'channel',
      projectId: null,
    }),
  ).toEqual(succeeded)
  const [{ chatId = '' } = {}] = await database.$client<{ chatId: string }[]>`
    select id as "chatId" from chats where workspace_id = ${wayne}`
  await database.$client`
    insert into message_attachments (workspace_id, chat_id, id, uploader_id, name, media_type, size, content, created_at)
    values (${wayne}, ${chatId}, 'attachment-wayne', ${alice}, 'photo.png', 'image/png', 3, ${Buffer.from([1, 2, 3])}, now())`
}
const archiveRecordsOf = async (response: Response) =>
  new TextDecoder()
    .decode(Bun.gunzipSync(new Uint8Array(await response.arrayBuffer())))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string } & Record<string, unknown>)

test('a request without the operator signature, signed with another secret, or signed over five minutes ago is refused and changes nothing', async () => {
  const requests = [
    ['GET', '/operator/workspaces', undefined],
    ['GET', `/operator/workspaces/${acme}/archive`, undefined],
    ['POST', `/operator/workspaces/${acme}/remove`, { name: 'Acme' }],
    ['GET', '/operator/workspace-links', undefined],
    ['POST', '/operator/workspace-links', { id: 'link-1', expiresAt: Date.now() + weekMilliseconds }],
  ] as const
  for (const [method, path, body] of requests) {
    expect((await app.request(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).status).toBe(401)
    for (const signing of [{ key: workspaceLinkKeyOf('another-secret') }, { signedAt: Date.now() - 301_000 }])
      expect((await asOperator(method, path, body, signing)).status).toBe(401)
  }
  const signedForTheList = authorizationOf('GET', '/operator/workspaces', '', {})
  const replayed = await app.request(`/operator/workspaces/${acme}/remove`, {
    method: 'POST',
    headers: { authorization: signedForTheList },
    body: JSON.stringify({ name: 'Acme' }),
  })
  expect(replayed.status).toBe(401)
  expect(await isDeleted(acme)).toBe(false)
  expect(await database.$client`select 1 from workspace_links`).toHaveLength(0)
})

test('the operator lists every workspace with its metadata only: name, creation date, members, sign-in and verified domains', async () => {
  await claimDomain(acme, 'acme.com')
  await claimDomain(acme, 'acme.org', { isVerified: false })
  const memberCounts = Object.fromEntries(
    (
      await database.$client<{ workspaceId: string; count: number }[]>`
        select workspace_id as "workspaceId", count(*)::int as count from memberships
        where removed_at is null group by workspace_id`
    ).map(({ workspaceId, count }) => [workspaceId, count]),
  )
  const listed = await asOperator('GET', '/operator/workspaces')
  expect(listed.status).toBe(200)
  const { workspaces } = (await listed.json()) as { workspaces: Record<string, unknown>[] }
  for (const workspace of workspaces)
    expect(Object.keys(workspace).sort()).toEqual([
      'claimedDomains',
      'createdAt',
      'id',
      'isBeingRemoved',
      'memberCount',
      'name',
      'signIn',
      'signInIssuer',
    ])
  expect(workspaces.map(({ createdAt: _, ...workspace }) => workspace)).toEqual([
    {
      id: acme,
      name: 'Acme',
      memberCount: memberCounts[acme],
      signIn: 'oidc',
      signInIssuer: 'https://idp.example.com',
      claimedDomains: ['acme.com'],
      isBeingRemoved: false,
    },
    {
      id: globex,
      name: 'Globex',
      memberCount: memberCounts[globex],
      signIn: 'account',
      signInIssuer: null,
      claimedDomains: [],
      isBeingRemoved: false,
    },
  ])
})

test('a link is recorded when issued with its note, still creates one workspace, and lists as pending, used, revoked or expired', async () => {
  const expiresAt = Math.floor((Date.now() + weekMilliseconds) / 1000) * 1000
  const issue = (id: string, extra: object = {}) =>
    asOperator('POST', '/operator/workspace-links', { id, expiresAt, ...extra })
  expect((await issue('link-pending', { note: ' Umbrella Corp ' })).status).toBe(201)
  expect((await issue('link-pending', { note: 'Again' })).status).toBe(409)
  for (const refused of [
    issue('link-long', { note: 'x'.repeat(201) }),
    issue('link.with.dots'),
    asOperator('POST', '/operator/workspace-links', { id: 'link-no-expiry' }),
  ])
    expect((await refused).status).toBe(400)
  for (const id of ['link-used', 'link-revoked']) expect((await issue(id)).status).toBe(201)
  expect((await issue('link-expired', { expiresAt: Date.now() - 1000 })).status).toBe(201)

  const used = { id: 'link-used', expiresAt }
  expect(await isWorkspaceLinkUnspent(database.$client, used)).toBe(true)
  await spendWorkspaceLink(database.$client, used)
  expect(await isWorkspaceLinkUnspent(database.$client, used)).toBe(false)
  expect(await revokeWorkspaceLink(database.$client, used)).toBe('already_used')
  const revoked = { id: 'link-revoked', expiresAt }
  expect(await revokeWorkspaceLink(database.$client, revoked)).toBe('revoked')
  expect(await revokeWorkspaceLink(database.$client, revoked)).toBe('already_revoked')
  expect((await rejectionOf(spendWorkspaceLink(database.$client, revoked))).message).toContain('This link is not valid')
  await spendWorkspaceLink(database.$client, { id: 'link-printed-before-records', expiresAt })

  const listed = await asOperator('GET', '/operator/workspace-links')
  const { links } = (await listed.json()) as { links: { id: string; note: string | null; status: string }[] }
  expect(links.map(({ id, note, status }) => ({ id, note, status })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
    { id: 'link-expired', note: null, status: 'expired' },
    { id: 'link-pending', note: 'Umbrella Corp', status: 'pending' },
    { id: 'link-printed-before-records', note: null, status: 'used' },
    { id: 'link-revoked', note: null, status: 'revoked' },
    { id: 'link-used', note: null, status: 'used' },
  ])
})

test('the archive of a workspace holds its events, files and members, and nothing of another workspace', async () => {
  await addWayneWithChatAndFile()
  const missing = await asOperator('GET', '/operator/workspaces/workspace-missing/archive')
  expect(missing.status).toBe(404)
  const archived = await asOperator('GET', `/operator/workspaces/${wayne}/archive`)
  expect(archived.status).toBe(200)
  const records = await archiveRecordsOf(archived)
  const recordsOfKind = (kind: string) => records.filter((record) => record.kind === kind)
  expect(records[0]).toMatchObject({ kind: 'archive', format: 1, workspace_id: wayne })
  expect(recordsOfKind('workspace')).toMatchObject([{ id: wayne, name: 'Wayne' }])
  const [{ email: aliceEmail = '' } = {}] = await database.$client<{ email: string }[]>`
    select email from users where id = ${alice}`
  expect(recordsOfKind('member')).toMatchObject([{ user_id: alice, email: aliceEmail, role: 'admin' }])
  const wayneChatIds = (
    await database.$client<{ id: string }[]>`select id from chats where workspace_id = ${wayne}`
  ).map(({ id }) => id)
  expect(recordsOfKind('chat').map(({ id }) => id)).toEqual(wayneChatIds)
  const [{ eventCount = 0 } = {}] = await database.$client<{ eventCount: number }[]>`
    select count(*)::int as "eventCount" from events where workspace_id = ${wayne}`
  expect(eventCount).toBeGreaterThan(0)
  expect(recordsOfKind('event')).toHaveLength(eventCount)
  expect(recordsOfKind('event').every(({ chat_id }) => wayneChatIds.includes(String(chat_id)))).toBe(true)
  expect(recordsOfKind('file')).toMatchObject([{ id: 'attachment-wayne', name: 'photo.png', content_base64: 'AQID' }])
  expect(records.slice(1).every((record) => !('workspace_id' in record))).toBe(true)
})

test('removing a workspace needs its exact name, releases its domains for another workspace, purges it, and leaves the others untouched', async () => {
  await addWayneWithChatAndFile()
  await claimDomain(wayne, 'wayne.com')
  await claimDomain(acme, 'acme.com')
  const [acmeRowsBefore, globexRowsBefore] = [await rowCountsOf(acme), await rowCountsOf(globex)]

  const misnamed = await asOperator('POST', `/operator/workspaces/${wayne}/remove`, { name: 'wayne' })
  expect(misnamed.status).toBe(400)
  expect(await misnamed.json()).toEqual({ error: 'name_mismatch' })
  expect((await asOperator('POST', `/operator/workspaces/${wayne}/remove`, {})).status).toBe(400)
  expect((await asOperator('POST', '/operator/workspaces/workspace-missing/remove', { name: 'Wayne' })).status).toBe(
    404,
  )
  expect(await isDeleted(wayne)).toBe(false)
  expect(await claimedDomainsOf(wayne)).toEqual(['wayne.com'])

  const removed = await asOperator('POST', `/operator/workspaces/${wayne}/remove`, { name: 'Wayne' })
  expect(removed.status).toBe(200)
  expect(await removed.json()).toEqual({ status: 'removed', releasedDomains: ['wayne.com'] })
  expect(await claimedDomainsOf(wayne)).toEqual([])
  await waitFor(async () => (await isDeleted(wayne)) === undefined)

  expect(Object.entries(await rowCountsOf(wayne)).filter(([, count]) => count > 0)).toEqual([])
  expect({ ...(await rowCountsOf(acme)), jobs: 0 }).toEqual({ ...acmeRowsBefore, jobs: 0 })
  expect({ ...(await rowCountsOf(globex)), jobs: 0 }).toEqual({ ...globexRowsBefore, jobs: 0 })
  expect(await claimedDomainsOf(acme)).toEqual(['acme.com'])
  await claimDomain(globex, 'wayne.com')
  expect(await claimedDomainsOf(globex)).toEqual(['wayne.com'])
})

test('removing a workspace its Admin already deleted purges it now instead of after the grace period', async () => {
  await addWayneWithChatAndFile()
  expect(
    await resultOf({ workspaceId: wayne, userId: alice }, 'workspace.deleteWorkspace', {
      workspaceId: wayne,
      confirmation: 'DELETE',
    }),
  ).toEqual(succeeded)
  expect((await asOperator('POST', `/operator/workspaces/${wayne}/remove`, { name: 'Wayne' })).status).toBe(200)
  await waitFor(async () => (await isDeleted(wayne)) === undefined)
})
