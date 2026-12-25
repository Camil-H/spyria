import { afterAll, beforeEach, expect, test } from 'bun:test'
import { openSessions, suspendedWorkspaceNameOf } from '../auth/sessions.ts'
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
  succeeded,
  testAuthSettings,
  waitFor,
} from '../testing/testing.ts'
import { operatorSignatureOf } from './operator-requests.ts'
import {
  type ArchiveCounts,
  type ArchivePage,
  archiveCountsOf,
  archiveKinds,
  fileChunkBytes,
  filePageRows,
} from './workspace-archive.ts'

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
const isSuspended = async (workspaceId: string) =>
  (
    await database.$client<{ isSuspended: boolean }[]>`
      select suspended_at is not null as "isSuspended" from workspaces where workspace_id = ${workspaceId}`
  )[0]?.isSuspended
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

test('a request without the operator signature, signed with another secret, signed over five minutes ago, or sent a second time is refused and changes nothing', async () => {
  const requests = [
    ['GET', '/operator/workspaces', undefined],
    ['POST', `/operator/workspaces/${acme}/close`, { name: 'Acme' }],
    ['GET', `/operator/workspaces/${acme}/archive/manifest`, undefined],
    ['GET', `/operator/workspaces/${acme}/archive/records?kind=member&after=`, undefined],
    ['GET', `/operator/workspaces/${acme}/archive/files/attachment-acme/chunks/0`, undefined],
    ['POST', `/operator/workspaces/${acme}/purge`, { name: 'Acme' }],
    ['POST', `/operator/workspaces/${acme}/suspend`, { name: 'Acme' }],
    ['POST', `/operator/workspaces/${acme}/resume`, { name: 'Acme' }],
    ['GET', '/operator/log', undefined],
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
  expect(await isSuspended(acme)).toBe(false)
  expect(await database.$client`select 1 from operator_log`).toHaveLength(0)
  expect(await database.$client`select 1 from workspace_links`).toHaveLength(0)
})

test('the operator lists every workspace with its metadata only: name, creation date, how it was created, members, sign-in, plan and verified domains', async () => {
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
      'createdThrough',
      'id',
      'includedRuntimeHours',
      'isBeingRemoved',
      'isSuspended',
      'machineHours',
      'memberCount',
      'name',
      'plan',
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
      isSuspended: false,
      machineHours: 0,
      plan: 'grandfathered',
      includedRuntimeHours: null,
      createdThrough: 'first-workspace',
    },
    {
      id: globex,
      name: 'Globex',
      memberCount: memberCounts[globex],
      signIn: 'account',
      signInIssuer: null,
      claimedDomains: [],
      isBeingRemoved: false,
      isSuspended: false,
      machineHours: 0,
      plan: 'grandfathered',
      includedRuntimeHours: null,
      createdThrough: 'operator-link',
    },
  ])
})

test('the operator sees the hours the hosts Spyria created for each workspace have run this month', async () => {
  await database.$client`
    insert into runtime_hosts (workspace_id, id, name, status, running_runtimes, created_by, created_at,
      machine_state, machine_desired_state, machine_size, machine_state_changed_at)
    values (${acme}, 'created-host', 'Created host', 'online', 0, ${alice}, now(), 'running', 'running', 'small', now())`
  await database.$client`
    insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
    values (${acme}, 'closed', 'created-host', 'small', now() - interval '30 minutes', now() - interval '15 minutes'),
      (${acme}, 'open', 'created-host', 'small', now() - interval '15 minutes', null),
      (${acme}, 'last month', 'created-host', 'small', now() - interval '40 days', now() - interval '35 days')`
  const { workspaces } = (await (await asOperator('GET', '/operator/workspaces')).json()) as {
    workspaces: { id: string; machineHours: number }[]
  }
  expect(workspaces.find(({ id }) => id === acme)?.machineHours).toBeCloseTo(0.5, 1)
  expect(workspaces.find(({ id }) => id === globex)?.machineHours).toBe(0)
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
  await expect(spendWorkspaceLink(database.$client, revoked)).rejects.toThrow('This link is not valid')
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
const archiveReference = { file: 'spyria-workspace-wayne.ndjson.gz', bytes: 2048, sha256: 'a'.repeat(64) }
const purge = async (workspaceId: string, name: string, counts?: ArchiveCounts) =>
  asOperator('POST', `/operator/workspaces/${workspaceId}/purge`, {
    name,
    counts: counts ?? (await archiveCountsOf(database.$client, workspaceId)),
    archive: archiveReference,
  })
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
const isHalted = async (workspaceId: string) =>
  (
    await database.$client`
      select 1 from jobs where workspace_id = ${workspaceId} and type = 'workspace.halt'
        and state in ('queued', 'running')`
  ).length === 0
const haltedNow = async (workspaceId: string) => {
  await database.$client`
    update jobs set run_at = now() where workspace_id = ${workspaceId} and type = 'workspace.halt' and state = 'queued'`
  await waitFor(() => isHalted(workspaceId))
}
type ArchiveRecord = { kind: string } & Record<string, unknown>
const archivePathOf = (workspaceId: string) => `/operator/workspaces/${workspaceId}/archive`
const exportOf = async (workspaceId: string) => {
  const manifestResponse = await asOperator('GET', `${archivePathOf(workspaceId)}/manifest`)
  expect(manifestResponse.status).toBe(200)
  const manifest = (await manifestResponse.json()) as { format: number; workspace: object; counts: ArchiveCounts }
  const records: ArchiveRecord[] = []
  let pages = 0
  for (const kind of archiveKinds) {
    let after: string | null = ''
    while (after !== null) {
      const query = new URLSearchParams({ kind, after })
      const response = await asOperator('GET', `${archivePathOf(workspaceId)}/records?${query}`)
      expect(response.status).toBe(200)
      const page = (await response.json()) as ArchivePage
      records.push(...page.records.map((record) => ({ kind, ...record })))
      after = page.next
      pages++
    }
  }
  const contentOf = async (fileId: string) => {
    const file = records.find((record) => record.kind === 'file' && record.id === fileId)
    const chunks: Buffer[] = []
    for (let index = 0; index < Number(file?.chunks); index++) {
      const response = await asOperator('GET', `${archivePathOf(workspaceId)}/files/${fileId}/chunks/${index}`)
      expect(response.status).toBe(200)
      chunks.push(Buffer.from(await response.arrayBuffer()))
    }
    return Buffer.concat(chunks)
  }
  return { manifest, records, pages, contentOf }
}

test('the export of a closed workspace pages its events, files and members, with counts and hashes, and nothing of another workspace', async () => {
  await addWayneWithChatAndFile()
  const scanContent = Buffer.alloc(2 * fileChunkBytes + 5, 7)
  await database.$client`
    insert into message_attachments (workspace_id, chat_id, id, uploader_id, name, media_type, size, content, created_at)
    select workspace_id, chat_id, 'attachment-scan', uploader_id, 'scan.bin', 'application/octet-stream',
      ${scanContent.length}, ${scanContent}, created_at + interval '1 second'
    from message_attachments where workspace_id = ${wayne} and id = 'attachment-wayne'`
  await database.$client`
    insert into message_attachments (workspace_id, chat_id, id, uploader_id, name, media_type, size, content, created_at)
    select workspace_id, chat_id, 'attachment-note-' || lpad(number::text, 2, '0'), uploader_id, 'note.txt',
      'text/plain', 1, decode('2a', 'hex'), created_at
    from message_attachments, generate_series(1, ${filePageRows}) as number
    where workspace_id = ${wayne} and id = 'attachment-wayne'`
  expect((await asOperator('GET', `${archivePathOf('workspace-missing')}/manifest`)).status).toBe(404)
  const whileOpen = await asOperator('GET', `${archivePathOf(wayne)}/manifest`)
  expect(whileOpen.status).toBe(409)
  expect(await whileOpen.json()).toEqual({ error: 'workspace_not_closed' })
  expect((await close(wayne, 'Wayne')).status).toBe(200)
  for (const path of ['manifest', 'records?kind=member&after=', 'files/attachment-wayne/chunks/0']) {
    const whileStopping = await asOperator('GET', `${archivePathOf(wayne)}/${path}`)
    expect(whileStopping.status).toBe(409)
    expect(await whileStopping.json()).toEqual({ error: 'workspace_still_stopping' })
  }
  await haltedNow(wayne)

  const { manifest, records, pages, contentOf } = await exportOf(wayne)
  const recordsOfKind = (kind: string) => records.filter((record) => record.kind === kind)
  expect(manifest).toMatchObject({ format: 1, workspace: { id: wayne, name: 'Wayne' } })
  const [{ email: aliceEmail = '' } = {}] = await database.$client<{ email: string }[]>`
    select email from users where id = ${alice}`
  expect(recordsOfKind('member')).toMatchObject([{ user_id: alice, email: aliceEmail, role: 'admin' }])
  const wayneChatIds = (
    await database.$client<{ id: string }[]>`select id from chats where workspace_id = ${wayne} order by id`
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
  const sha256Of = (content: Buffer) => new Bun.CryptoHasher('sha256').update(content).digest('hex')
  expect(recordsOfKind('file')).toHaveLength(filePageRows + 2)
  expect(recordsOfKind('file')).toContainEqual(
    expect.objectContaining({
      id: 'attachment-scan',
      bytes: scanContent.length,
      chunks: 3,
      sha256: sha256Of(scanContent),
    }),
  )
  expect(recordsOfKind('file').every((record) => !('content' in record))).toBe(true)
  expect(pages).toBe(archiveKinds.length + 1)
  expect(await contentOf('attachment-wayne')).toEqual(Buffer.from([1, 2, 3]))
  expect((await contentOf('attachment-scan')).equals(scanContent)).toBe(true)
  expect(records.every((record) => !('workspace_id' in record))).toBe(true)
  expect(manifest.counts).toEqual({
    member: 1,
    chat: wayneChatIds.length,
    event: eventCount,
    workspace_event: recordsOfKind('workspace_event').length,
    file: filePageRows + 2,
    file_chunk: filePageRows + 4,
  })
  for (const path of [
    'files/attachment-scan/chunks/3',
    'files/attachment-acme/chunks/0',
    'files/attachment-scan/chunks/x',
    'files/attachment-scan/chunks/683',
  ])
    expect((await asOperator('GET', `${archivePathOf(wayne)}/${path}`)).status).toBe(404)
  expect((await asOperator('GET', `${archivePathOf(wayne)}/records?kind=sessions&after=`)).status).toBe(400)

  await database.$client`update workspaces set purge_at = now() - interval '1 second' where workspace_id = ${wayne}`
  const oncePurgeDue = await asOperator('GET', `${archivePathOf(wayne)}/manifest`)
  expect(oncePurgeDue.status).toBe(409)
  expect(await oncePurgeDue.json()).toEqual({ error: 'workspace_purge_started' })
})

test('closing a workspace needs its exact name and ends its sessions like an Admin deletion, keeping its data and domains', async () => {
  await addWayneWithChatAndFile()
  await issueTestSession(database, wayne, alice)
  await claimDomain(wayne, 'wayne.com')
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

test('a purge whose archive counts other records than the server holds erases nothing and releases no domain', async () => {
  await addWayneWithChatAndFile()
  await claimDomain(wayne, 'wayne.com')
  expect((await close(wayne, 'Wayne')).status).toBe(200)
  const counts = await archiveCountsOf(database.$client, wayne)
  for (const archived of [{ ...counts, event: counts.event - 1 }, { ...counts, file_chunk: 0 }, undefined]) {
    const refused = await asOperator('POST', `/operator/workspaces/${wayne}/purge`, {
      name: 'Wayne',
      counts: archived,
      archive: archiveReference,
    })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({ error: 'archive_incomplete' })
  }
  expect(await claimedDomainsOf(wayne)).toEqual(['wayne.com'])
  expect(await deletionOf(wayne)).toMatchObject({ leaseAfterDeletion: true, purgeJobs: 1 })
  expect((await purge(wayne, 'Wayne', counts)).status).toBe(200)
  expect(await claimedDomainsOf(wayne)).toEqual([])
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
  await haltedNow(wayne)
  const { manifest, records } = await exportOf(wayne)
  expect(records.filter(({ kind }) => kind === 'file')).toHaveLength(manifest.counts.file)
  expect((await purge(wayne, 'Wayne', manifest.counts)).status).toBe(200)
  expect(await deletionOf(wayne)).toEqual({ leaseAfterDeletion: true, purgeJobsAtPurge: 1, purgeJobs: 1 })
  await closedTenMinutesAgo(wayne)
  expect((await purge(wayne, 'Wayne', manifest.counts)).status).toBe(200)
  await waitFor(async () => (await isDeleted(wayne)) === undefined)
})

type LoggedAction = {
  action: string
  workspaceId: string
  workspaceName: string
  archive: unknown
  plan: unknown
  selfServe: unknown
}
const operatorLogOf = async (workspaceId: string) => {
  const response = await asOperator('GET', '/operator/log')
  expect(response.status).toBe(200)
  const { entries } = (await response.json()) as { entries: (LoggedAction & { recordedAt: string })[] }
  return entries.filter((entry) => entry.workspaceId === workspaceId).map(({ recordedAt: _, ...entry }) => entry)
}
const suspend = (workspaceId: string, name: string) =>
  asOperator('POST', `/operator/workspaces/${workspaceId}/suspend`, { name })
const resume = (workspaceId: string, name: string) =>
  asOperator('POST', `/operator/workspaces/${workspaceId}/resume`, { name })
const jobStateOf = async (workspaceId: string, id: string) =>
  (
    await database.$client<{ state: string }[]>`
      select state from jobs where workspace_id = ${workspaceId} and id = ${id}`
  )[0]?.state
const activeSessionsStatusOf = async (token: string) =>
  (await app.request('/auth/active-sessions', { headers: { authorization: `Bearer ${token}` } })).status

test('removing a workspace needs the reference of its archive, and the operator log keeps the close, the export, the removal with that archive and the erase once the workspace is gone', async () => {
  await addWayneWithChatAndFile()
  expect((await close(wayne, 'Wayne')).status).toBe(200)
  await haltedNow(wayne)
  const { manifest } = await exportOf(wayne)
  for (const archive of [
    undefined,
    { ...archiveReference, sha256: 'not-a-hash' },
    { ...archiveReference, file: '../x' },
  ]) {
    const refused = await asOperator('POST', `/operator/workspaces/${wayne}/purge`, {
      name: 'Wayne',
      counts: manifest.counts,
      archive,
    })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'archive_reference_required' })
  }
  await closedTenMinutesAgo(wayne)
  expect((await purge(wayne, 'Wayne', manifest.counts)).status).toBe(200)
  await waitFor(async () => (await isDeleted(wayne)) === undefined)
  expect(await operatorLogOf(wayne)).toEqual([
    { action: 'closed', workspaceId: wayne, workspaceName: 'Wayne', archive: null, plan: null, selfServe: null },
    { action: 'exported', workspaceId: wayne, workspaceName: 'Wayne', archive: null, plan: null, selfServe: null },
    {
      action: 'removed',
      workspaceId: wayne,
      workspaceName: 'Wayne',
      archive: { ...archiveReference, counts: manifest.counts },
      plan: null,
      selfServe: null,
    },
    { action: 'erased', workspaceId: wayne, workspaceName: 'Wayne', archive: null, plan: null, selfServe: null },
  ])
})

test('a workspace its Admin deleted is in the operator log once it is erased', async () => {
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  expect(
    await resultOf({ workspaceId: wayne, userId: alice }, 'workspace.deleteWorkspace', {
      workspaceId: wayne,
      confirmation: 'DELETE',
    }),
  ).toEqual(succeeded)
  expect(await operatorLogOf(wayne)).toEqual([])
  await database.$client`update workspaces set purge_at = now() where workspace_id = ${wayne}`
  await database.$client`
    update jobs set run_at = now() where workspace_id = ${wayne} and state = 'queued'
      and type in ('workspace.halt', 'workspace.purge')`
  await waitFor(async () => (await isDeleted(wayne)) === undefined)
  expect(await operatorLogOf(wayne)).toEqual([
    { action: 'erased', workspaceId: wayne, workspaceName: 'Wayne', archive: null, plan: null, selfServe: null },
  ])
})

test('suspending a workspace needs its exact name, signs everyone out and keeps them out, and holds its queued work without erasing anything', async () => {
  await addWayneWithChatAndFile()
  const { token } = await issueTestSession(database, wayne, alice)
  expect(await activeSessionsStatusOf(token)).toBe(200)
  const rowsBefore = await rowCountsOf(wayne)

  const misnamed = await suspend(wayne, 'wayne')
  expect(misnamed.status).toBe(400)
  expect(await misnamed.json()).toEqual({ error: 'name_mismatch' })
  expect((await asOperator('POST', `/operator/workspaces/${wayne}/suspend`, {})).status).toBe(400)
  expect((await suspend('workspace-missing', 'Wayne')).status).toBe(404)
  expect(await isSuspended(wayne)).toBe(false)

  expect(await (await suspend(wayne, 'Wayne')).json()).toEqual({ status: 'suspended' })
  expect(await isSuspended(wayne)).toBe(true)
  expect(await isDeleted(wayne)).toBe(false)
  expect(await sessionsOf(wayne)).toHaveLength(0)
  expect(await activeSessionsStatusOf(token)).toBe(401)
  expect(await openSessions(database, alice, wayne)).toHaveLength(0)
  expect(await suspendedWorkspaceNameOf(database, alice, wayne)).toBe('Wayne')
  expect(await suspendedWorkspaceNameOf(database, alice, acme)).toBeUndefined()
  expect(
    await database.$client`
      select 1 from jobs where workspace_id = ${wayne} and type = 'workspace.halt' and state = 'queued'
        and run_at > now() + interval '5 minutes'`,
  ).toHaveLength(1)
  const heldId = crypto.randomUUID()
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
    values (${wayne}, ${heldId}, 'audit.sweep', '{}'::jsonb, now(), 0, 'queued')`
  await Bun.sleep(200)
  expect(await jobStateOf(wayne, heldId)).toBe('queued')
  expect({ ...(await rowCountsOf(wayne)), jobs: 0, sessions: 0, workspace_events: 0 }).toEqual({
    ...rowsBefore,
    jobs: 0,
    sessions: 0,
    workspace_events: 0,
  })

  expect(await (await suspend(wayne, 'Wayne')).json()).toEqual({ status: 'already_suspended' })
  expect((await operatorLogOf(wayne)).map(({ action }) => action)).toEqual(['suspended'])
  expect(
    (
      await database.$client<{ type: string }[]>`
        select type from workspace_events where workspace_id = ${wayne} and type like 'workspace.%' order by created_at`
    ).map(({ type }) => type),
  ).toEqual(['workspace.suspended'])
})

test('a suspended workspace keeps its claimed domains, so no other workspace can claim them meanwhile', async () => {
  await addWayneWithChatAndFile()
  await claimDomain(wayne, 'wayne.com')
  expect((await suspend(wayne, 'Wayne')).status).toBe(200)
  expect(await claimedDomainsOf(wayne)).toEqual(['wayne.com'])
  await expect(claimDomain(globex, 'wayne.com')).rejects.toBeInstanceOf(Error)
  expect(await claimedDomainsOf(globex)).toEqual([])
})

test('resuming a suspended workspace needs its exact name, lets its members sign in again and runs the work it held', async () => {
  await addWayneWithChatAndFile()
  expect((await suspend(wayne, 'Wayne')).status).toBe(200)
  const heldId = crypto.randomUUID()
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
    values (${wayne}, ${heldId}, 'audit.sweep', '{}'::jsonb, now(), 0, 'queued')`

  expect((await resume(wayne, 'wayne')).status).toBe(400)
  expect(await isSuspended(wayne)).toBe(true)
  expect(await (await resume(wayne, 'Wayne')).json()).toEqual({ status: 'resumed' })
  expect(await isSuspended(wayne)).toBe(false)
  expect(await openSessions(database, alice, wayne)).toHaveLength(1)
  expect(await suspendedWorkspaceNameOf(database, alice)).toBeUndefined()
  await waitFor(async () => (await jobStateOf(wayne, heldId)) !== 'queued')
  expect(await (await resume(wayne, 'Wayne')).json()).toEqual({ status: 'not_suspended' })
  expect((await operatorLogOf(wayne)).map(({ action }) => action)).toEqual(['suspended', 'resumed'])
})

test('a workspace being removed is neither suspended nor turned back on, and a suspended one is still removed and erased', async () => {
  await addWayneWithChatAndFile()
  expect((await setPlan(wayne, 'Wayne', { plan: 'team' })).status).toBe(200)
  expect((await suspend(wayne, 'Wayne')).status).toBe(200)
  expect((await close(wayne, 'Wayne')).status).toBe(200)
  expect(await isDeleted(wayne)).toBe(true)
  const resumeRefused = await resume(wayne, 'Wayne')
  expect(resumeRefused.status).toBe(409)
  expect(await resumeRefused.json()).toEqual({ error: 'workspace_being_removed' })
  expect(await isSuspended(wayne)).toBe(true)
  await haltedNow(wayne)
  expect((await asOperator('GET', `${archivePathOf(wayne)}/manifest`)).status).toBe(200)
  expect((await operatorLogOf(wayne)).map(({ action }) => action)).toEqual([
    'plan_set',
    'suspended',
    'closed',
    'exported',
  ])
  await closedTenMinutesAgo(wayne)
  expect((await purge(wayne, 'Wayne')).status).toBe(200)
  await waitFor(async () => (await isDeleted(wayne)) === undefined)
  expect(Object.entries(await rowCountsOf(wayne)).filter(([, count]) => count > 0)).toEqual([])
  expect((await operatorLogOf(wayne)).map(({ action }) => action)).toEqual([
    'plan_set',
    'suspended',
    'closed',
    'exported',
    'removed',
    'erased',
  ])

  await addWorkspaceWithAdmin(database, 'workspace-oscorp', 'Oscorp', alice)
  expect((await close('workspace-oscorp', 'Oscorp')).status).toBe(200)
  const refused = await suspend('workspace-oscorp', 'Oscorp')
  expect(refused.status).toBe(409)
  expect(await refused.json()).toEqual({ error: 'workspace_being_removed' })
  expect(await isSuspended('workspace-oscorp')).toBe(false)
  const planRefused = await setPlan('workspace-oscorp', 'Oscorp', { plan: 'enterprise' })
  expect(planRefused.status).toBe(409)
  expect(await planRefused.json()).toEqual({ error: 'workspace_being_removed' })
  expect(await planOf('workspace-oscorp')).toBeUndefined()
})

const setPlan = (workspaceId: string, name: string, plan: unknown) =>
  asOperator('POST', `/operator/workspaces/${workspaceId}/plan`, { name, plan })
const planOf = async (workspaceId: string) =>
  (
    await database.$client<{ plan: string; includedRuntimeHours: unknown }[]>`
      select plan, included_runtime_hours as "includedRuntimeHours" from workspace_plans
      where workspace_id = ${workspaceId}`
  )[0]
const listedPlanOf = async (workspaceId: string) => {
  const { workspaces } = (await (await asOperator('GET', '/operator/workspaces')).json()) as {
    workspaces: { id: string; plan: string; includedRuntimeHours: unknown }[]
  }
  const workspace = workspaces.find(({ id }) => id === workspaceId)
  return { plan: workspace?.plan, includedRuntimeHours: workspace?.includedRuntimeHours }
}
const hours = { small: 400, medium: 100, large: 20 }

test('a workspace that existed before billing has no plan row and lists as grandfathered', async () => {
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  expect(await planOf(wayne)).toBeUndefined()
  expect(await listedPlanOf(wayne)).toEqual({ plan: 'grandfathered', includedRuntimeHours: null })
})

test('the operator sets a plan with the exact name of the workspace, and the operator log keeps each plan set', async () => {
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  const misnamed = await setPlan(wayne, 'wayne', { plan: 'team' })
  expect(misnamed.status).toBe(400)
  expect(await misnamed.json()).toEqual({ error: 'name_mismatch' })
  expect((await asOperator('POST', `/operator/workspaces/${wayne}/plan`, { plan: { plan: 'team' } })).status).toBe(400)
  expect((await setPlan('workspace-missing', 'Wayne', { plan: 'team' })).status).toBe(404)
  expect(await planOf(wayne)).toBeUndefined()

  const enterprise = await setPlan(wayne, 'Wayne', { plan: 'enterprise', includedRuntimeHours: hours })
  expect(enterprise.status).toBe(200)
  expect(await enterprise.json()).toEqual({
    status: 'set',
    plan: { plan: 'enterprise', includedRuntimeHours: hours },
  })
  expect(await planOf(wayne)).toEqual({ plan: 'enterprise', includedRuntimeHours: hours })
  expect(await listedPlanOf(wayne)).toEqual({ plan: 'enterprise', includedRuntimeHours: hours })

  expect((await setPlan(wayne, 'Wayne', { plan: 'enterprise' })).status).toBe(200)
  expect(await planOf(wayne)).toEqual({ plan: 'enterprise', includedRuntimeHours: null })
  expect((await setPlan(wayne, 'Wayne', { plan: 'starter' })).status).toBe(200)
  expect(await planOf(wayne)).toEqual({ plan: 'starter', includedRuntimeHours: null })

  expect(await operatorLogOf(wayne)).toEqual([
    {
      action: 'plan_set',
      workspaceId: wayne,
      workspaceName: 'Wayne',
      archive: null,
      plan: { plan: 'enterprise', includedRuntimeHours: hours },
      selfServe: null,
    },
    {
      action: 'plan_set',
      workspaceId: wayne,
      workspaceName: 'Wayne',
      archive: null,
      plan: { plan: 'enterprise', includedRuntimeHours: null },
      selfServe: null,
    },
    {
      action: 'plan_set',
      workspaceId: wayne,
      workspaceName: 'Wayne',
      archive: null,
      plan: { plan: 'starter', includedRuntimeHours: null },
      selfServe: null,
    },
  ])
})

test('a plan that is not known, or runtime hours outside Enterprise, are refused with the reason and change nothing', async () => {
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  for (const [plan, message] of [
    [{ plan: 'free' }, 'The plan is one of starter, team, enterprise'],
    [undefined, 'The plan is one of starter, team, enterprise'],
    [
      { plan: 'team', includedRuntimeHours: hours },
      'Only Enterprise takes included runtime hours: Team has the hours its plan includes',
    ],
    [
      { plan: 'enterprise', includedRuntimeHours: { small: 400, medium: 100 } },
      'The included runtime hours are a whole number from 0 to 1000000 for each of small, medium, large',
    ],
  ] as const) {
    const refused = await setPlan(wayne, 'Wayne', plan)
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'plan_not_valid', message })
  }
  expect(await planOf(wayne)).toBeUndefined()
  expect(await operatorLogOf(wayne)).toEqual([])
})

const subscriptionOf = async (workspaceId: string) =>
  (
    await database.$client<{ plan: string; subscriptionId: string | null; status: string | null }[]>`
      select plan, provider_subscription_id as "subscriptionId", subscription_status as status from workspace_plans
      where workspace_id = ${workspaceId}`
  )[0]

test('the operator cannot set the plan of a workspace that still pays through a live subscription, so the customer is never billed for a plan they no longer have', async () => {
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  for (const status of ['trialing', 'active', 'past_due']) {
    await database.$client`
      insert into workspace_plans (workspace_id, plan, changed_at, provider_subscription_id, subscription_status)
      values (${wayne}, 'team', now(), 'sub-live', ${status})
      on conflict (workspace_id) do update set plan = 'team', provider_subscription_id = 'sub-live',
        subscription_status = excluded.subscription_status`
    for (const plan of ['enterprise', 'starter', 'team']) {
      const refused = await setPlan(wayne, 'Wayne', { plan })
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ error: 'subscription_still_live' })
    }
    expect(await subscriptionOf(wayne)).toEqual({ plan: 'team', subscriptionId: 'sub-live', status })
  }
  expect(await operatorLogOf(wayne)).toEqual([])
})

test('the operator’s plan on a workspace whose subscription ended is no longer tied to that subscription, so its late events cannot take the plan away', async () => {
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  await database.$client`
    insert into workspace_plans (workspace_id, plan, changed_at, provider_subscription_id, subscription_status)
    values (${wayne}, 'starter', now(), 'sub-ended', 'canceled')`

  expect((await setPlan(wayne, 'Wayne', { plan: 'team' })).status).toBe(200)

  expect(await subscriptionOf(wayne)).toEqual({ plan: 'team', subscriptionId: null, status: null })
})
