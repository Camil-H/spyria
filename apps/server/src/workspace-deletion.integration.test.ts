import { afterAll, expect, test } from 'bun:test'
import { createTestDatabase } from '@spyria/db/testing'
import { claimedDomainsOf, openSessions } from './auth/sessions.ts'
import { hasNoWorkspace } from './auth/sso.ts'
import { startJobWorker } from './job-worker.ts'
import {
  acme,
  addWorkspaceWithAdmin,
  alice,
  aliceInAcme,
  bobInAcme,
  captureLogs,
  failedWith,
  globex,
  issueTestSession,
  openSharedTestApp,
  sessionTokenOf,
  succeeded,
  waitFor,
  workspaceEventsOf,
} from './testing/testing.ts'
import { abandonFailedCleanup, purgeWorkspaceNow, restoreWorkspace } from './workspace-deletion.ts'

const { database, app, gateway, llmGateway, resultOf } = await openSharedTestApp()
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

const aliceInGlobex = { workspaceId: globex, userId: alice }
const deleteAs = (member: { workspaceId: string; userId: string }, confirmation = 'DELETE') =>
  resultOf(member, 'workspace.deleteWorkspace', { workspaceId: member.workspaceId, confirmation })
const queryAs = (token: string) =>
  app.request('/api/query', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(['transform', [{ id: 'chats', name: 'chats', args: [] }]]),
  })
const workspaceOf = async (workspaceId: string) =>
  (
    await database.$client<{ isDeleted: boolean; purgeAt: number | null }[]>`
      select deleted_at is not null as "isDeleted", (extract(epoch from purge_at) * 1000)::float8 as "purgeAt"
      from workspaces where workspace_id = ${workspaceId}`
  )[0]
const purgeJobsOf = (workspaceId: string) =>
  database.$client<{ runAt: number }[]>`
    select (extract(epoch from run_at) * 1000)::float8 as "runAt" from jobs where workspace_id = ${workspaceId} and type = 'workspace.purge'`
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
const jobStateOf = async (workspaceId: string, id: string) =>
  (
    await database.$client<
      { state: string }[]
    >`select state from jobs where workspace_id = ${workspaceId} and id = ${id}`
  )[0]?.state
const sevenDaysMilliseconds = 7 * 24 * 60 * 60 * 1000

test('only an active Admin deletes the workspace, and only with DELETE typed', async () => {
  expect(await deleteAs(bobInAcme)).toEqual(failedWith('Only an Admin can delete this workspace'))
  expect(await deleteAs(aliceInAcme, 'delete')).not.toEqual(succeeded)
  expect((await workspaceOf(acme))?.isDeleted).toBe(false)
})

test('chat events stay append-only for a workspace that is not being purged, whatever the session settings', async () => {
  const refused = database.$client.begin(async (sql) => {
    await sql`select set_config('spyria.purging_workspace', ${acme}, true)`
    await sql`delete from events where workspace_id = ${acme}`
  })
  await expect(refused).rejects.toThrow(new Error('events are append-only: DELETE rejected'))
})

test('deleting a workspace ends its sessions, tokens and sign-ins at once, keeps its data for seven days, and the operator can restore it', async () => {
  try {
    const session = await issueTestSession(database, globex, alice)
    expect((await queryAs(session.token)).status).toBe(200)
    const deletedAt = Date.now()
    expect(await deleteAs(aliceInGlobex)).toEqual(succeeded)

    expect((await queryAs(session.token)).status).toBe(403)
    expect(await database.$client`select 1 from sessions where workspace_id = ${globex}`).toHaveLength(0)
    expect(await openSessions(database, alice, globex)).toHaveLength(0)
    expect((await openSessions(database, alice)).map(({ workspaceId }) => workspaceId)).toEqual([acme])
    const workspace = await workspaceOf(globex)
    expect(workspace?.isDeleted).toBe(true)
    expect((workspace?.purgeAt ?? 0) - deletedAt).toBeWithin(
      sevenDaysMilliseconds - 60_000,
      sevenDaysMilliseconds + 60_000,
    )
    const [purgeJob, ...otherPurgeJobs] = await purgeJobsOf(globex)
    expect(otherPurgeJobs).toEqual([])
    expect(Math.abs((purgeJob?.runAt ?? 0) - (workspace?.purgeAt ?? 0))).toBeLessThan(60_000)
    expect((await rowCountsOf(globex)).chats).toBeGreaterThan(0)
    await database.$client`
      insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
      values (${globex}, 'sweep-while-deleted', 'sessions.sweep', '{}', now(), 0, 'queued')`
    await Bun.sleep(300)
    expect(await jobStateOf(globex, 'sweep-while-deleted')).toBe('queued')
    expect(
      (
        await database.$client`
      select type from jobs where workspace_id = ${globex} and state = 'queued' order by type`
      ).map(({ type }) => type),
    ).toEqual(['sessions.sweep', 'workspace.halt', 'workspace.purge'])
    expect(await workspaceEventsOf(database, globex)).toContainEqual({
      type: 'workspace.deleted',
      actorId: alice,
      payload: { purgeAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
    })

    await restoreWorkspace(database, globex)
    expect((await workspaceOf(globex))?.isDeleted).toBe(false)
    expect(await purgeJobsOf(globex)).toHaveLength(0)
    expect(await openSessions(database, alice, globex)).toHaveLength(1)
    expect((await workspaceEventsOf(database, globex)).map(({ type }) => type)).toContain('workspace.restored')
    await waitFor(async () => (await jobStateOf(globex, 'sweep-while-deleted')) !== 'queued')
    await expect(restoreWorkspace(database, globex)).rejects.toThrow(
      new Error(`Workspace ${globex} is not scheduled for deletion, or its purge has started`),
    )
  } finally {
    await database.$client`update workspaces set deleted_at = null, purge_at = null where workspace_id = ${globex}`
  }
})

test('deleting a workspace cancels its queued work but keeps the queued cleanup that alone knows a removed key, tool server or container', async () => {
  try {
    await database.$client`
      insert into jobs (workspace_id, id, type, payload, run_at, attempts, state) values
      (${globex}, 'key-removal-before-deletion', 'profile.gateway-sync',
        ${JSON.stringify({ memberId: alice, key: { provider: 'openai', id: 'removed-key' } })}::jsonb, now() + interval '1 hour', 0, 'queued'),
      (${globex}, 'server-removal-before-deletion', 'profile.tool-server-removal',
        ${JSON.stringify({ gatewayName: 'removed-server' })}::jsonb, now() + interval '1 hour', 0, 'queued'),
      (${globex}, 'discard-before-deletion', 'runtime.discard', '{}', now() + interval '1 hour', 0, 'queued'),
      (${globex}, 'prompt-before-deletion', 'agent.prompt', '{}', now() + interval '1 hour', 0, 'queued')`
    expect(await deleteAs(aliceInGlobex)).toEqual(succeeded)

    expect(await jobStateOf(globex, 'key-removal-before-deletion')).toBe('queued')
    expect(await jobStateOf(globex, 'server-removal-before-deletion')).toBe('queued')
    expect(await jobStateOf(globex, 'discard-before-deletion')).toBe('queued')
    expect(await jobStateOf(globex, 'prompt-before-deletion')).toBeUndefined()
  } finally {
    await database.$client`
      delete from jobs where workspace_id = ${globex} and id in
        ('key-removal-before-deletion', 'server-removal-before-deletion', 'discard-before-deletion')`
    await restoreWorkspace(database, globex)
  }
})

test('a deleted workspace keeps its verified domains reserved but without effect, so their members sign in to other workspaces until it is restored', async () => {
  const [{ domain = '' } = {}] = await database.$client<{ domain: string }[]>`
    select split_part(email, '@', 2) as domain from users where id = ${alice}`
  const claimsOn = () => database.$client.begin(async (sql) => [...(await claimedDomainsOf(sql, domain))])
  const enforceSso = (workspaceId: string) =>
    database.$client`
      insert into workspace_sso (workspace_id, preset, issuer, client_id, encrypted_client_secret, updated_at)
      values (${workspaceId}, 'oidc', ${`https://idp.example/${workspaceId}`}, ${`spyria-${workspaceId}`}, 'sealed', now())`
  try {
    await enforceSso(globex)
    await database.$client`
      insert into domain_claims (workspace_id, domain, token, created_at, verified_at)
      values (${globex}, ${domain}, 'globex-token', now(), now())`
    expect(await openSessions(database, alice, acme)).toHaveLength(0)
    expect(await deleteAs(aliceInGlobex)).toEqual(succeeded)

    expect(await claimsOn()).toEqual([])
    expect(await openSessions(database, alice, acme)).toHaveLength(1)
    await enforceSso(acme)
    const claimedByAcme = database.$client`
      insert into domain_claims (workspace_id, domain, token, created_at, verified_at)
      values (${acme}, ${domain}, 'acme-token', now(), now())`
    await expect(claimedByAcme).rejects.toThrow('domain_claims_one_verified_per_domain')
    await database.$client`delete from workspace_sso where workspace_id = ${acme}`

    await restoreWorkspace(database, globex)
    expect(await claimsOn()).toEqual([{ workspaceId: globex, domain }])
    expect(await openSessions(database, alice, acme)).toHaveLength(0)
  } finally {
    await database.$client`delete from domain_claims where domain = ${domain}`
    await database.$client`delete from workspace_sso where workspace_id in (${acme}, ${globex})`
    await database.$client`update workspaces set deleted_at = null, purge_at = null where workspace_id = ${globex}`
  }
})

test('a purge job that runs before its purge time stays queued until then, rather than ending and keeping the workspace for good', async () => {
  const stark = 'workspace-stark'
  await addWorkspaceWithAdmin(database, stark, 'Stark', alice)
  expect(await deleteAs({ workspaceId: stark, userId: alice })).toEqual(succeeded)
  const purgeDelayMilliseconds = 1500
  await database.$client`
    update workspaces set purge_at = now() + make_interval(secs => ${purgeDelayMilliseconds / 1000})
    where workspace_id = ${stark}`
  await database.$client`
    update jobs set run_at = now() where workspace_id = ${stark} and type = 'workspace.purge' and state = 'queued'`

  const purgeJobOfStark = async () =>
    (
      await database.$client<{ state: string; untilPurgeMilliseconds: number }[]>`
        select jobs.state, (extract(epoch from workspaces.purge_at - jobs.run_at) * 1000)::float8 as "untilPurgeMilliseconds"
        from jobs join workspaces using (workspace_id)
        where jobs.workspace_id = ${stark} and jobs.type = 'workspace.purge'`
    )[0]
  const isRescheduledForPurgeTime = (job: Awaited<ReturnType<typeof purgeJobOfStark>>) =>
    job?.state === 'queued' && Math.abs(job.untilPurgeMilliseconds) < 100
  await waitFor(async () => isRescheduledForPurgeTime(await purgeJobOfStark()))
  expect(await workspaceOf(stark)).toMatchObject({ isDeleted: true })

  await purgeWorkspaceNow(database, stark)
  await waitFor(async () => (await workspaceOf(stark)) === undefined)
})

test('the purge erases every row of the workspace with its chat history, gateway keys, shared connections and members who belong nowhere else, and leaves other workspaces untouched', async () => {
  const wayne = 'workspace-wayne'
  const aliceInWayne = { workspaceId: wayne, userId: alice }
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  await database.$client`insert into users (id, email) values ('member-dana', 'dana@example.com')`
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name) values (${wayne}, 'member-dana', 'member', 'Dana')`
  const added = await app.request('/api/llm-credentials', {
    method: 'POST',
    headers: { authorization: `Bearer ${await sessionTokenOf(database, wayne, 'member-dana')}` },
    body: JSON.stringify({ provider: 'openai', secret: `fake-key-${crypto.randomUUID()}` }),
  })
  expect(added.status).toBe(201)
  const [{ virtualKeyId = '' } = {}] = await database.$client<{ virtualKeyId: string }[]>`
    select virtual_key_id as "virtualKeyId" from member_gateway_keys where workspace_id = ${wayne}`
  await database.$client`
    insert into workspace_connections (workspace_id, id, name, gateway_name, url, sign_in, tools, is_reviewed)
    values (${wayne}, 'connection-docs', 'Docs', ${`docs-${crypto.randomUUID()}`}, 'https://docs.example.com/mcp', 'shared', '[]', true)`
  expect(
    await resultOf(aliceInWayne, 'workspace.createChat', {
      workspaceId: wayne,
      id: `chat-${crypto.randomUUID()}`,
      name: 'General',
      type: 'channel',
      projectId: null,
    }),
  ).toEqual(succeeded)
  const [{ chatId: wayneChat = '' } = {}] = await database.$client<{ chatId: string }[]>`
    select id as "chatId" from chats where workspace_id = ${wayne}`
  await database.$client`
    insert into message_attachments (workspace_id, chat_id, id, uploader_id, name, media_type, size, content, created_at)
    values (${wayne}, ${wayneChat}, 'attachment-wayne', ${alice}, 'photo.png', 'image/png', 3, ${Buffer.from([1, 2, 3])}, now())`
  expect((await rowCountsOf(wayne)).events).toBeGreaterThan(0)
  expect((await rowCountsOf(wayne)).message_attachments).toBe(1)
  const [acmeRowsBefore, globexRowsBefore] = [await rowCountsOf(acme), await rowCountsOf(globex)]
  expect(await deleteAs(aliceInWayne)).toEqual(succeeded)

  await purgeWorkspaceNow(database, wayne)
  await waitFor(async () => (await workspaceOf(wayne)) === undefined)

  expect(Object.entries(await rowCountsOf(wayne)).filter(([, count]) => count > 0)).toEqual([])
  expect({ ...(await rowCountsOf(acme)), jobs: 0 }).toEqual({ ...acmeRowsBefore, jobs: 0 })
  expect({ ...(await rowCountsOf(globex)), jobs: 0 }).toEqual({ ...globexRowsBefore, jobs: 0 })
  expect((await gateway.request(`/api/governance/virtual-keys/${virtualKeyId}`)).status).toBe(404)
  expect(
    (await database.$client`select id from users where id in (${alice}, 'member-dana') order by id`).map(
      ({ id }) => id,
    ),
  ).toEqual([alice])
})

test('once the last workspace of the instance is purged, its sign-in settings are gone, its creator keeps their account and a workspace can be created again', async () => {
  const instance = await createTestDatabase()
  let instanceWorker: ReturnType<typeof startJobWorker> | undefined
  try {
    const sql = instance.database.$client
    await sql`truncate workspaces, users cascade`
    await sql`insert into users (id, email) values ('member-erin', 'erin@umbrella.com')`
    await sql`
      insert into account_identities (issuer, subject, user_id) values ('https://accounts.google.com', 'erin', 'member-erin')`
    await sql`
      insert into workspaces (workspace_id, name, created_by, created_at, deleted_at, purge_at)
      values ('umbrella', 'Umbrella', 'member-erin', now(), now(), now())`
    await sql`
      insert into workspace_sso (workspace_id, preset, issuer, client_id, encrypted_client_secret, updated_at)
      values ('umbrella', 'oidc', 'https://idp.umbrella.com', 'spyria', '', now())`
    await sql`
      insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
      values ('umbrella', 'purge', 'workspace.purge', '{"stage":"release","actorId":"member-erin"}', now(), 0, 'queued')`
    expect(await hasNoWorkspace(sql)).toBe(false)
    instanceWorker = startJobWorker(instance.database, { pollIntervalMilliseconds: 5, cleanupPollMilliseconds: 20 })
    await waitFor(async () => (await sql`select 1 from workspaces`).length === 0)
    expect(await hasNoWorkspace(sql)).toBe(true)
    expect(await sql`select 1 from workspace_sso`).toHaveLength(0)
    expect((await sql`select id from users`).map(({ id }) => id)).toEqual(['member-erin'])
    expect(await sql`select 1 from account_identities`).toHaveLength(1)
  } finally {
    await instanceWorker?.stop()
    await instance.drop()
  }
})

const cleanupJobsOf = (workspaceId: string) =>
  database.$client<{ id: string; type: string; state: string; attempts: number; lastError: string | null }[]>`
    select id, type, state, attempts, last_error as "lastError" from jobs
    where workspace_id = ${workspaceId} and type in ('runtime.stop', 'runtime.remove', 'runtime.discard', 'profile.gateway-sync')
    order by id`
const deletedWorkspaceNamed = async (id: string, name: string) => {
  await addWorkspaceWithAdmin(database, id, name, alice)
  expect(await deleteAs({ workspaceId: id, userId: alice })).toEqual(succeeded)
  return id
}

test('the operator abandons the cleanup jobs that failed or wait for a retry after failing, and leaves those that never failed or are running', async () => {
  const oscorp = await deletedWorkspaceNamed('workspace-oscorp', 'Oscorp')
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, last_error, claimed_at) values
      (${oscorp}, 'removal-failed', 'runtime.remove', '{}', now(), 5, 'failed', 'Host offline', null),
      (${oscorp}, 'stop-waiting-for-its-hourly-retry', 'runtime.stop', '{}', now() + interval '1 hour', 0, 'queued', 'Host offline', null),
      (${oscorp}, 'discard-waiting-for-its-next-attempt', 'runtime.discard', '{}', now() + interval '1 hour', 2, 'queued', 'Host unreachable', null),
      (${oscorp}, 'sync-never-failed', 'profile.gateway-sync', '{}', now() + interval '1 hour', 0, 'queued', null, null),
      (${oscorp}, 'removal-running', 'runtime.remove', '{}', now() + interval '5 minutes', 1, 'running', 'Host offline', now())`

  expect(
    [...(await abandonFailedCleanup(database, oscorp))].toSorted((first, second) =>
      first.type.localeCompare(second.type),
    ),
  ).toEqual([
    { type: 'runtime.discard', lastError: 'Host unreachable' },
    { type: 'runtime.remove', lastError: 'Host offline' },
    { type: 'runtime.stop', lastError: 'Host offline' },
  ])
  expect((await cleanupJobsOf(oscorp)).map(({ id }) => id)).toEqual(['removal-running', 'sync-never-failed'])
  expect((await workspaceOf(oscorp))?.isDeleted).toBe(true)

  await database.$client`delete from jobs where workspace_id = ${oscorp} and id in ('removal-running', 'sync-never-failed')`
  await purgeWorkspaceNow(database, oscorp)
  await waitFor(async () => (await workspaceOf(oscorp)) === undefined)
})

test('the purge re-queues a failed cleanup job for an hour later and keeps the workspace, again after each failure, and erases the workspace once the job succeeds', async () => {
  const stark = await deletedWorkspaceNamed('workspace-stark', 'Stark')
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, last_error)
    values (${stark}, 'removal-on-a-lost-host', 'runtime.remove', '{}', now(), 5, 'failed', 'Host offline')`
  const logged = captureLogs()
  const purgeBlockedLogs = () =>
    logged.events.filter(
      ({ event, attributes }) => event === 'workspace.purge_blocked' && attributes?.['workspace.id'] === stark,
    )
  const removalOf = async () => (await cleanupJobsOf(stark)).find(({ id }) => id === 'removal-on-a-lost-host')
  try {
    await purgeWorkspaceNow(database, stark)
    await waitFor(async () => (await removalOf())?.state === 'queued')
    expect(await removalOf()).toMatchObject({ state: 'queued', attempts: 0, lastError: 'Host offline' })
    expect(purgeBlockedLogs()).toHaveLength(1)
    expect(purgeBlockedLogs()[0]?.attributes?.['job.types']).toBe('runtime.remove×1')
    expect((await workspaceOf(stark))?.isDeleted).toBe(true)

    await database.$client`
      update jobs set state = 'failed', attempts = 5, last_error = 'Host still offline', finished_at = now()
      where workspace_id = ${stark} and id = 'removal-on-a-lost-host'`
    await waitFor(async () => (await removalOf())?.state === 'queued' && purgeBlockedLogs().length === 2)
    expect(await removalOf()).toMatchObject({ state: 'queued', attempts: 0, lastError: 'Host still offline' })
    expect((await workspaceOf(stark))?.isDeleted).toBe(true)

    await database.$client`
      update jobs set state = 'done', finished_at = now() where workspace_id = ${stark} and id = 'removal-on-a-lost-host'`
    await waitFor(async () => (await workspaceOf(stark)) === undefined)
    expect((await cleanupJobsOf(stark)).map(({ id }) => id)).toEqual([])
    expect(purgeBlockedLogs()).toHaveLength(2)
  } finally {
    logged.restore()
  }
})
