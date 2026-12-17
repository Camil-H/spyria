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
  issueTestSession,
  openSharedTestApp,
  rejectionOf,
  succeeded,
  testAuthSettings,
  waitFor,
} from '../testing/testing.ts'
import { operatorSignatureOf } from './operator-requests.ts'
import { archiveLinesStreamOf, fileChunkBytes } from './workspace-archive.ts'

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
  const nonce = crypto.randomUUID()
  const signature = operatorSignatureOf(key, { method, pathAndQuery: path, body }, { timestamp, nonce })
  return `Spyria-Operator ${timestamp}.${nonce}.${signature}`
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

test('a request without the operator signature, signed with another secret, signed over five minutes ago, or sent a second time is refused and changes nothing', async () => {
  const requests = [
    ['GET', '/operator/workspaces', undefined],
    ['POST', `/operator/workspaces/${acme}/close`, { name: 'Acme' }],
    ['GET', `/operator/workspaces/${acme}/archive`, undefined],
    ['POST', `/operator/workspaces/${acme}/purge`, { name: 'Acme' }],
    ['GET', '/operator/workspace-links', undefined],
    ['POST', '/operator/workspace-links', { id: 'link-1', expiresAt: Date.now() + weekMilliseconds }],
  ] as const
  for (const [method, path, body] of requests) {
    expect((await app.request(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).status).toBe(401)
    for (const signing of [{ key: workspaceLinkKeyOf('another-secret') }, { signedAt: Date.now() - 301_000 }])
      expect((await asOperator(method, path, body, signing)).status).toBe(401)
  }
  const sendWith = (authorization: string, path: string, body?: object) =>
    app.request(path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  const signedForTheList = authorizationOf('GET', '/operator/workspaces', '', {})
  expect((await sendWith(signedForTheList, `/operator/workspaces/${acme}/close`, { name: 'Acme' })).status).toBe(401)
  expect((await sendWith(signedForTheList, '/operator/workspaces')).status).toBe(200)
  expect((await sendWith(signedForTheList, '/operator/workspaces')).status).toBe(401)
  const oversized = await asOperator('POST', '/operator/workspace-links', { id: 'link-1', note: 'x'.repeat(70_000) })
  expect(oversized.status).toBe(413)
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
    issue('link-beyond-dates', { expiresAt: 9e15 }),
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

const close = (workspaceId: string, name: string) =>
  asOperator('POST', `/operator/workspaces/${workspaceId}/close`, { name })
const purge = (workspaceId: string, name: string) =>
  asOperator('POST', `/operator/workspaces/${workspaceId}/purge`, { name })
const deletionOf = async (workspaceId: string) =>
  (
    await database.$client<{ leaseAfterDeletion: boolean; purgeJobsAtPurge: number; purgeJobs: number }[]>`
      select purge_at >= deleted_at + interval '6 minutes' as "leaseAfterDeletion",
        (select count(*)::int from jobs where jobs.workspace_id = workspaces.workspace_id
          and jobs.type = 'workspace.purge' and jobs.state = 'queued' and jobs.run_at = workspaces.purge_at)
          as "purgeJobsAtPurge",
        (select count(*)::int from jobs where jobs.workspace_id = workspaces.workspace_id
          and jobs.type = 'workspace.purge') as "purgeJobs"
      from workspaces where workspace_id = ${workspaceId}`
  )[0]
const sessionsOf = async (workspaceId: string) =>
  database.$client`select id from sessions where workspace_id = ${workspaceId}`
const closedTenMinutesAgo = async (workspaceId: string) => {
  await database.$client`
    update workspaces set deleted_at = deleted_at - interval '10 minutes' where workspace_id = ${workspaceId}`
  await database.$client`
    update jobs set run_at = run_at - interval '10 minutes'
    where workspace_id = ${workspaceId} and type = 'workspace.halt' and state = 'queued'`
}

test('the archive of a closed workspace holds its events, files and members, and nothing of another workspace', async () => {
  await addWayneWithChatAndFile()
  const scanContent = Buffer.alloc(2 * fileChunkBytes + 5, 7)
  await database.$client`
    insert into message_attachments (workspace_id, chat_id, id, uploader_id, name, media_type, size, content, created_at)
    select workspace_id, chat_id, 'attachment-scan', uploader_id, 'scan.bin', 'application/octet-stream',
      ${scanContent.length}, ${scanContent}, created_at + interval '1 second'
    from message_attachments where workspace_id = ${wayne} and id = 'attachment-wayne'`
  expect((await asOperator('GET', '/operator/workspaces/workspace-missing/archive')).status).toBe(404)
  const whileOpen = await asOperator('GET', `/operator/workspaces/${wayne}/archive`)
  expect(whileOpen.status).toBe(409)
  expect(await whileOpen.json()).toEqual({ error: 'workspace_not_closed' })
  expect((await close(wayne, 'Wayne')).status).toBe(200)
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
  expect(recordsOfKind('workspace_event')).toContainEqual(
    expect.objectContaining({ type: 'workspace.deleted', actor_kind: 'system', actor_id: 'operator' }),
  )
  expect(recordsOfKind('file')).toMatchObject([
    { id: 'attachment-wayne', name: 'photo.png', size: 3, chunks: 1 },
    { id: 'attachment-scan', name: 'scan.bin', size: scanContent.length, chunks: 3 },
  ])
  expect(recordsOfKind('file').every((record) => !('content' in record))).toBe(true)
  const contentOf = (fileId: string) =>
    Buffer.from(
      recordsOfKind('file_chunk')
        .filter(({ file_id }) => file_id === fileId)
        .sort((first, second) => Number(first.index) - Number(second.index))
        .map(({ content_base64 }) => String(content_base64))
        .join(''),
      'base64',
    )
  expect(contentOf('attachment-wayne')).toEqual(Buffer.from([1, 2, 3]))
  expect(contentOf('attachment-scan').equals(scanContent)).toBe(true)
  expect(records.slice(1).every((record) => !('workspace_id' in record))).toBe(true)

  await database.$client`update workspaces set purge_at = now() - interval '1 second' where workspace_id = ${wayne}`
  const oncePurgeDue = await asOperator('GET', `/operator/workspaces/${wayne}/archive`)
  expect(oncePurgeDue.status).toBe(409)
  expect(await oncePurgeDue.json()).toEqual({ error: 'workspace_purge_started' })
})

test('an export left unread ends its own snapshot after a while, releasing its locks, and its reader is told so', async () => {
  await addWayneWithChatAndFile()
  expect((await close(wayne, 'Wayne')).status).toBe(200)
  const canLockArchivedTables = () =>
    database.$client
      .begin((sql) => sql`lock table workspaces, memberships, users in access exclusive mode nowait`)
      .then(
        () => true,
        () => false,
      )
  const reader = archiveLinesStreamOf(database.$client, wayne, { stalledAfterMilliseconds: 500 }).getReader()
  expect((await reader.read()).done).toBe(false)
  expect((await reader.read()).done).toBe(false)
  expect(await canLockArchivedTables()).toBe(false)
  await waitFor(canLockArchivedTables)
  expect((await rejectionOf(reader.read())).message).toBe('The archive was not read for too long, so its export ended')
})

test('closing a workspace needs its exact name and ends its sessions like an Admin deletion, keeping its data and domains', async () => {
  await addWayneWithChatAndFile()
  await claimDomain(wayne, 'wayne.com')
  await issueTestSession(database, wayne, alice)
  expect((await sessionsOf(wayne)).length).toBeGreaterThan(0)

  const misnamed = await close(wayne, 'wayne')
  expect(misnamed.status).toBe(400)
  expect(await misnamed.json()).toEqual({ error: 'name_mismatch' })
  expect((await asOperator('POST', `/operator/workspaces/${wayne}/close`, {})).status).toBe(400)
  expect((await close('workspace-missing', 'Wayne')).status).toBe(404)
  expect((await purge(wayne, 'Wayne')).status).toBe(409)
  expect(await isDeleted(wayne)).toBe(false)

  expect(await (await close(wayne, 'Wayne')).json()).toEqual({ status: 'closed' })
  expect(await isDeleted(wayne)).toBe(true)
  expect(await sessionsOf(wayne)).toHaveLength(0)
  expect(await claimedDomainsOf(wayne)).toEqual(['wayne.com'])
  expect((await rowCountsOf(wayne)).message_attachments).toBe(1)
  expect(
    (
      await database.$client<{ type: string }[]>`
        select type from jobs where workspace_id = ${wayne} and type like 'workspace.%' order by type`
    ).map(({ type }) => type),
  ).toEqual(['workspace.halt', 'workspace.purge'])
  expect((await close(wayne, 'Wayne')).status).toBe(200)
  expect((await deletionOf(wayne))?.purgeJobs).toBe(1)
})

test('purging a closed workspace waits for the job lease after closing, runs on the database clock, releases its domains and leaves the others untouched', async () => {
  await addWayneWithChatAndFile()
  await claimDomain(wayne, 'wayne.com')
  await claimDomain(acme, 'acme.com')
  const [acmeRowsBefore, globexRowsBefore] = [await rowCountsOf(acme), await rowCountsOf(globex)]
  expect((await close(wayne, 'Wayne')).status).toBe(200)

  expect((await purge(wayne, 'wayne')).status).toBe(400)
  expect(await claimedDomainsOf(wayne)).toEqual(['wayne.com'])
  const justClosed = await purge(wayne, 'Wayne')
  expect(justClosed.status).toBe(200)
  const { purgeAt, ...released } = (await justClosed.json()) as { purgeAt: string }
  expect(released).toEqual({ status: 'purging', releasedDomains: ['wayne.com'] })
  expect(Date.parse(purgeAt)).toBeGreaterThan(Date.now() + 5 * 60 * 1000)
  expect(await deletionOf(wayne)).toEqual({ leaseAfterDeletion: true, purgeJobsAtPurge: 1, purgeJobs: 1 })
  expect(await claimedDomainsOf(wayne)).toEqual([])
  await claimDomain(globex, 'wayne.com')
  expect(await claimedDomainsOf(globex)).toEqual(['wayne.com'])
  await database.$client`delete from domain_claims where workspace_id = ${globex}`
  await database.$client`delete from workspace_sso where workspace_id = ${globex}`

  await closedTenMinutesAgo(wayne)
  expect((await purge(wayne, 'Wayne')).status).toBe(200)
  await waitFor(async () => (await isDeleted(wayne)) === undefined)

  expect(Object.entries(await rowCountsOf(wayne)).filter(([, count]) => count > 0)).toEqual([])
  expect({ ...(await rowCountsOf(acme)), jobs: 0 }).toEqual({ ...acmeRowsBefore, jobs: 0 })
  expect({ ...(await rowCountsOf(globex)), jobs: 0 }).toEqual({ ...globexRowsBefore, jobs: 0 })
  expect(await claimedDomainsOf(acme)).toEqual(['acme.com'])
})

test('removing a workspace its Admin already deleted keeps its one purge job and brings it forward instead of adding another', async () => {
  await addWayneWithChatAndFile()
  expect(
    await resultOf({ workspaceId: wayne, userId: alice }, 'workspace.deleteWorkspace', {
      workspaceId: wayne,
      confirmation: 'DELETE',
    }),
  ).toEqual(succeeded)
  expect((await close(wayne, 'Wayne')).status).toBe(200)
  expect((await deletionOf(wayne))?.purgeJobs).toBe(1)
  const archived = await asOperator('GET', `/operator/workspaces/${wayne}/archive`)
  expect(archived.status).toBe(200)
  expect((await archiveRecordsOf(archived)).filter(({ kind }) => kind === 'workspace')).toHaveLength(1)
  expect((await purge(wayne, 'Wayne')).status).toBe(200)
  expect(await deletionOf(wayne)).toEqual({ leaseAfterDeletion: true, purgeJobsAtPurge: 1, purgeJobs: 1 })
  await closedTenMinutesAgo(wayne)
  expect((await purge(wayne, 'Wayne')).status).toBe(200)
  await waitFor(async () => (await isDeleted(wayne)) === undefined)
})
