import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { schema } from '@spyria/db/zero'
import type { Job } from '@spyria/db/zero-queries'
import {
  type ChatId,
  chatId,
  defaultDeployment,
  runtimeHostId as toRuntimeHostId,
  workspaceId as toWorkspaceId,
  type WorkspaceId,
} from '@spyria/kernel'
import {
  createRuntimeJobs,
  createRuntimeTransactor,
  ensureRuntimeRunning,
  hostUpdateCommandOf,
} from '@spyria/runtime/server'
import { createWorkspaceJobs } from '@spyria/workspace/server'
import { createApp } from '../app.ts'
import { claimCodeOfCreatedHosts } from '../machines/created-host-settings.ts'
import { resumeWorkspaceByOperator, suspendWorkspaceByOperator } from '../operator/instance-workspaces.ts'
import { createdHostSettingsFor, createFakeMachineCloud } from '../testing/fake-machine-cloud.ts'
import {
  acme,
  addWorkspaceWithAdmin,
  alice,
  aliceInAcme,
  bobInAcme,
  captureConsole,
  captureLogs,
  failedWith,
  globex,
  openSharedTestApp,
  requestMutation,
  sessionTokenOf,
  succeeded,
  testAuthSettings,
  testSecretsKeyring,
  testSpyriaAgentImage,
  waitFor,
  waitingOnLock,
  workspaceEventsOf,
} from '../testing/testing.ts'
import { createRuntimeHostGateway, serverWebSocket } from './gateway.ts'

setDefaultTimeout(30_000)

const { database } = await openSharedTestApp()
const zeroDatabase = zeroDrizzle(schema, database)
const fakeCloud = createFakeMachineCloud()
const createdHosts = createdHostSettingsFor(fakeCloud.machineCloud)
const gateway = createRuntimeHostGateway({
  secretsKeyring: testSecretsKeyring,
  databases: () => [database],
  pingIntervalMilliseconds: 100,
  hostUpdateCommandOf: hostUpdateCommandOf({ deployment: defaultDeployment, origin: testAuthSettings.appOrigin }),
})
const app = createApp({ database, ...testAuthSettings, runtimeHosts: gateway, createdHosts })
const appWithoutCloud = createApp({ database, ...testAuthSettings, runtimeHosts: gateway })
const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: serverWebSocket })
const runtimeJobs = createRuntimeJobs(gateway.sandboxProvider, { currentImage: testSpyriaAgentImage, createdHosts })
const openedSockets: WebSocket[] = []
beforeEach(() => fakeCloud.reset())
afterEach(() => {
  for (const socket of openedSockets.splice(0)) socket.close()
})
afterAll(() => {
  void server.stop(true)
})

type Member = { workspaceId: string; userId: string }
const aliceInGlobex = { workspaceId: globex, userId: alice }
const gibibyte = 1024 ** 3
const hostSystem = {
  cpus: 2,
  memoryBytes: 8 * gibibyte,
  dockerVersion: '29.0.0',
  rootless: false,
  cgroupDriver: 'systemd',
  limitsEnforced: true,
}
const sha512 = (value: string) => createHash('sha512').update(value).digest('hex')
const claimCodeOf = claimCodeOfCreatedHosts(testAuthSettings.tokenSecret)

const requestAs = async (member: Member, method: string, path: string, body?: object, through = app) => {
  const response = await through.request(path, {
    method,
    headers: {
      authorization: `Bearer ${await sessionTokenOf(database, member.workspaceId, member.userId)}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null }
}
const hostRequest = { name: 'Team host', size: 'small', idleStopMinutes: 60 }
const createHost = (member: Member = aliceInAcme, request: object = hostRequest, through = app) =>
  requestAs(member, 'POST', '/api/runtime-hosts/created', request, through)
const createdHostId = async () => {
  const { status, body } = await createHost()
  if (status !== 201 || typeof body?.id !== 'string') throw new Error(`Creating a host failed with ${status}`)
  return body.id
}
const hostRow = async (hostId: string) => {
  const [row] = await database.$client`select * from runtime_hosts where id = ${hostId}`
  if (!row) throw new Error(`No runtime host ${hostId}`)
  return row
}
const millisecondsAt = async (hostId: string, column: 'machine_state_changed_at' | 'claim_expires_at') => {
  const [row] = await database.$client<{ at: number }[]>`
    select round(extract(epoch from ${database.$client(column)}) * 1000)::float8 as at
    from runtime_hosts where id = ${hostId}`
  return Number(row?.at)
}
const periodsOf = async (hostId: string) =>
  (
    await database.$client<{ size: string; stoppedAt: Date | null }[]>`
      select size, stopped_at as "stoppedAt" from created_host_periods where host_id = ${hostId} order by started_at`
  ).map(({ size, stoppedAt }) => ({ size, stoppedAt }))
const queuedJobs = async (type: string, workspace: string = acme) =>
  (
    await database.$client<{ payload: Record<string, unknown> }[]>`
      select payload from jobs where workspace_id = ${workspace} and type = ${type} and state = 'queued'`
  ).map(({ payload }) => ({ payload }))
const reconcile = async (
  hostId: string,
  { isLastAttempt = false, workspace = acme }: { isLastAttempt?: boolean; workspace?: WorkspaceId } = {},
) => {
  const passOf = (payload: Record<string, unknown>): Job => ({
    workspaceId: workspace,
    payload,
    isLastAttempt,
    isRetry: false,
    transact: (work) => zeroDatabase.transaction(work),
  })
  await database.$client`
    delete from jobs where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}`
  await runtimeJobs['runtime.machine_reconcile'](passOf({ hostId }))
  for (let next = await nextQueuedReconcileOf(hostId); next; next = await nextQueuedReconcileOf(hostId))
    await runtimeJobs['runtime.machine_reconcile'](passOf(next))
}
const nextQueuedReconcileOf = async (hostId: string) => {
  const [next] = await database.$client<{ payload: Record<string, unknown> }[]>`
    delete from jobs where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}
    returning payload`
  return next?.payload
}
const queuedReconciles = async (hostId: string) =>
  (
    await database.$client`
      select id from jobs where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}`
  ).length
const sweepWith = (payload: { watchingHostsSince?: number; dueAt?: number }) =>
  runtimeJobs['runtime.sweep']({
    workspaceId: acme,
    payload,
    isLastAttempt: false,
    isRetry: false,
    transact: (work) => zeroDatabase.transaction(work),
  })
const sweep = () => sweepWith({})
const onTimeSweepWatchingForADay = () =>
  sweepWith({ watchingHostsSince: Date.now() - 24 * 60 * 60_000, dueAt: Date.now() })
const workspaceJobs = createWorkspaceJobs({ cleanupPollMilliseconds: 1, failedCleanupRetryMilliseconds: 1 })
const workspaceJob = (
  workspace: WorkspaceId,
  type: keyof typeof workspaceJobs,
  payload: Record<string, unknown> = {},
) =>
  workspaceJobs[type]({
    workspaceId: workspace,
    payload: { actorId: alice, ...payload },
    isLastAttempt: false,
    isRetry: false,
    transact: (work) => zeroDatabase.transaction(work),
  })
const deleteWorkspace = (workspace: WorkspaceId) =>
  database.$client`update workspaces set deleted_at = now(), purge_at = now() where workspace_id = ${workspace}`
const mutate = (member: Member, name: string, args: Record<string, unknown>) =>
  requestMutation(app, database, member, name, args)
afterEach(async () => {
  await database.$client`
    delete from jobs where type = 'runtime.machine_reconcile' and workspace_id in (${acme}, ${globex})`
  await database.$client`delete from created_host_periods where workspace_id in (${acme}, ${globex})`
  await database.$client`
    update runtime_hosts set removed_at = now(), machine_state = 'stopped', machine_desired_state = 'absent'
    where workspace_id in (${acme}, ${globex}) and machine_state is not null and removed_at is null`
})

const pairHost = async (hostId: string) => {
  const code = await claimCodeOf({ workspaceId: acme, hostId })
  const connect = async () => {
    const socket = new WebSocket(`ws://localhost:${server.port}/host`)
    openedSockets.push(socket)
    const frames: Record<string, unknown>[] = []
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data)) as Record<string, unknown>
      if (frame.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }))
      frames.push(frame)
    }
    await new Promise((resolve) => {
      socket.onopen = resolve
    })
    return { socket, frames }
  }
  const claiming = await connect()
  claiming.socket.send(JSON.stringify({ type: 'claim', code }))
  await waitFor(() => claiming.frames.some((frame) => frame.type === 'token'))
  const token = claiming.frames.find((frame) => frame.type === 'token')?.token
  claiming.socket.close()
  const host = await connect()
  host.socket.send(
    JSON.stringify({ type: 'hello', token, system: hostSystem, hostVersion: 'test', protocolVersion: 7 }),
  )
  await waitFor(async () => (await hostRow(hostId)).status === 'online')
  return host.socket
}
const runningCreatedHost = async () => {
  const hostId = await createdHostId()
  await reconcile(hostId)
  return hostId
}
const stoppedCreatedHost = async () => {
  const hostId = await runningCreatedHost()
  await database.$client`update runtime_hosts set machine_desired_state = 'stopped' where id = ${hostId}`
  await reconcile(hostId)
  return hostId
}
const newRuntimeChat = async () => {
  const id = `chat-${crypto.randomUUID()}`
  await database.$client`
    insert into chats (workspace_id, id, type, visibility, owner_kind, owner_user_id, name, local_session, harness, archived, created_at)
    values (${acme}, ${id}, 'runtime', 'private', 'user', ${alice}, 'Runtime chat', false, null, false, now())`
  await database.$client`
    insert into chat_participants (workspace_id, chat_id, user_id, role_id) values (${acme}, ${id}, ${alice}, 'owner')`
  return chatId(id)
}
const ensure = (chat: ChatId) =>
  zeroDatabase.transaction((tx) =>
    ensureRuntimeRunning(
      { transactor: createRuntimeTransactor(tx), spyriaAgentImage: testSpyriaAgentImage },
      { workspaceId: acme, chatId: chat, id: crypto.randomUUID(), now: Date.now() },
    ),
  )
const makeIdle = (hostId: string) =>
  database.$client`
    update runtime_hosts set machine_state_changed_at = now() - interval '2 hours' where id = ${hostId}`
const ago = (minutes: number) =>
  database.$client`select now() - make_interval(mins => ${minutes}) as at`.then(([row]) => row?.at as Date)

test('an admin creates a host: Spyria wants it running, creates its machine in the cloud with a claim code derived for that host, whose hash only is stored, and the machine pairs with it', async () => {
  const { status, body } = await createHost()
  expect(status).toBe(201)
  const hostId = String(body?.id)
  const code = await claimCodeOf({ workspaceId: acme, hostId })
  expect(await hostRow(hostId)).toMatchObject({
    workspace_id: acme,
    name: 'Team host',
    status: 'waiting',
    owner_id: null,
    machine_state: 'creating',
    machine_desired_state: 'running',
    machine_size: 'small',
    idle_stop_minutes: 60,
    claim_code_hash: sha512(code),
  })
  expect(await queuedReconciles(hostId)).toBe(1)
  const createdAt = await millisecondsAt(hostId, 'machine_state_changed_at')
  await reconcile(hostId)
  expect(fakeCloud.calls as unknown[]).toEqual([
    {
      action: 'create',
      request: {
        workspaceId: acme,
        hostId,
        size: 'small',
        claimUrl: `${testAuthSettings.appOrigin}/h/${code}`,
        createKey: `${hostId}-${createdAt}`,
      },
    },
  ])
  expect((await hostRow(hostId)).machine_state).toBe('running')
  expect(await periodsOf(hostId)).toEqual([{ size: 'small', stoppedAt: null }])
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create'])
  await pairHost(hostId)
  expect((await hostRow(hostId)).status).toBe('online')
})

test('creating a host is refused to a member, on an install that cannot create hosts, with a size it does not offer, and past the limit, storing nothing more', async () => {
  const hostsBefore = (await database.$client`select id from runtime_hosts`).length
  expect(await createHost(bobInAcme)).toMatchObject({ status: 403 })
  expect(await createHost(aliceInAcme, hostRequest, appWithoutCloud)).toMatchObject({
    status: 400,
    body: { error: 'created_hosts_off' },
  })
  expect(await createHost(aliceInAcme, { ...hostRequest, size: 'huge' })).toMatchObject({
    status: 400,
    body: { error: 'created_host_request_invalid' },
  })
  expect(await createHost(aliceInAcme, { ...hostRequest, idleStopMinutes: 5 })).toMatchObject({ status: 400 })
  expect((await database.$client`select id from runtime_hosts`).length).toBe(hostsBefore)
  await createdHostId()
  expect(await createHost()).toMatchObject({ status: 400, body: { error: 'created_host_limit_reached' } })
  expect((await createHost(aliceInGlobex)).status).toBe(201)
})

test('a machine the cloud is still changing frees the worker and is checked again later, and is failed once it is still changing on the last check', async () => {
  const hostId = await createdHostId()
  fakeCloud.states.set(hostId, 'changing')
  const pass = (payload: Record<string, unknown>) =>
    runtimeJobs['runtime.machine_reconcile']({
      workspaceId: acme,
      payload,
      isLastAttempt: false,
      isRetry: false,
      transact: (work) => zeroDatabase.transaction(work),
    })
  await database.$client`
    delete from jobs where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}`
  await pass({ hostId })
  expect(await queuedJobs('runtime.machine_reconcile')).toEqual([{ payload: { hostId, pass: 1 } }])
  expect((await hostRow(hostId)).machine_state).toBe('creating')
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual([])

  await database.$client`
    delete from jobs where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}`
  const logs = captureLogs()
  await pass({ hostId, pass: 299 })
  logs.restore()
  expect(logs.events.map(({ event }) => event)).toContain('runtime.machine_failed')
  expect(await queuedReconciles(hostId)).toBe(0)
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'failed',
    machine_failure: 'The cloud did not finish changing the machine in time',
  })
})

test('a new intent while the machine is between checks starts its own count of checks, due at once, instead of the count of the change before it', async () => {
  const hostId = await stoppedCreatedHost()
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, serial_key)
    values (${acme}, ${crypto.randomUUID()}, 'runtime.machine_reconcile', ${JSON.stringify({ hostId, pass: 290 })}::jsonb,
      now() + interval '5 seconds', 2, 'queued', ${`created-host/${hostId}`})`
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  const [queued] = await database.$client<{ payload: Record<string, unknown>; attempts: number; isDue: boolean }[]>`
    select payload, attempts, run_at <= now() as "isDue" from jobs
    where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}`
  expect(queued?.payload.pass).toBeUndefined()
  expect(queued).toMatchObject({ attempts: 0, isDue: true })
  expect(await queuedReconciles(hostId)).toBe(1)
})

test('a failed creation, on its last attempt, shows the cloud’s reason, and Try again creates the machine with a new create key', async () => {
  const hostId = await createdHostId()
  fakeCloud.refuse('create', 'EC2 RunInstances answered 400: InsufficientInstanceCapacity')
  await reconcile(hostId, { isLastAttempt: true })
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'failed',
    machine_desired_state: 'running',
    machine_failure: 'EC2 RunInstances answered 400: InsufficientInstanceCapacity',
  })
  await database.$client`update runtime_hosts set machine_state_changed_at = ${await ago(11)} where id = ${hostId}`
  await sweep()
  expect(await queuedReconciles(hostId)).toBe(0)
  fakeCloud.allow('create')
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  expect(await hostRow(hostId)).toMatchObject({ machine_state: 'starting', machine_failure: null })
  await reconcile(hostId)
  expect((await hostRow(hostId)).machine_state).toBe('running')
  const [first, second] = fakeCloud.calls.flatMap((call) => (call.action === 'create' ? [call.request.createKey] : []))
  expect(second).toBeDefined()
  expect(second).not.toBe(first)
})

test('a machine that fails to stop stops counting its hours, since Spyria no longer runs it, and Start opens a new period at the size it starts at', async () => {
  const hostId = await runningCreatedHost()
  expect((await periodsOf(hostId)).map(({ stoppedAt }) => stoppedAt)).toEqual([null])
  await database.$client`update runtime_hosts set machine_desired_state = 'stopped' where id = ${hostId}`
  fakeCloud.refuse('stop', 'EC2 StopInstances answered 500: InternalError')
  await reconcile(hostId, { isLastAttempt: true })
  fakeCloud.allow('stop')
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'failed',
    machine_failure: 'EC2 StopInstances answered 500: InternalError',
  })
  expect((await periodsOf(hostId)).map(({ stoppedAt }) => stoppedAt !== null)).toEqual([true])

  await database.$client`update runtime_hosts set machine_pending_size = 'large' where id = ${hostId}`
  fakeCloud.states.set(hostId, 'stopped')
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  await reconcile(hostId)
  expect((await hostRow(hostId)).machine_state).toBe('running')
  expect((await periodsOf(hostId)).map(({ size, stoppedAt }) => ({ size, isStopped: stoppedAt !== null }))).toEqual([
    { size: 'small', isStopped: true },
    { size: 'large', isStopped: false },
  ])
})

test('a running host with no chat running for its idle time is wanted stopped, its machine stops and its hours stop counting; a host kept on does not', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  await sweep()
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
  await makeIdle(hostId)
  await sweep()
  expect(await hostRow(hostId)).toMatchObject({ machine_state: 'running', machine_desired_state: 'stopped' })
  expect(await queuedReconciles(hostId)).toBe(1)
  await sweep()
  expect(await queuedReconciles(hostId)).toBe(1)
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'stop'])
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  expect((await periodsOf(hostId)).map(({ stoppedAt }) => stoppedAt !== null)).toEqual([true])

  const keptOn = await createHost(aliceInGlobex, { ...hostRequest, idleStopMinutes: null })
  expect((await hostRow(String(keptOn.body?.id))).idle_stop_minutes).toBeNull()
})

test('a prompt that needs a stopped host wakes it and says so, and the size an admin changed applies before it starts', async () => {
  const hostId = await stoppedCreatedHost()
  expect(
    await mutate(aliceInAcme, 'runtime.editCreatedHost', {
      workspaceId: acme,
      hostId,
      size: 'large',
      idleStopMinutes: 30,
    }),
  ).toEqual(succeeded)
  expect(await hostRow(hostId)).toMatchObject({
    machine_size: 'small',
    machine_pending_size: 'large',
    idle_stop_minutes: 30,
  })
  const runtime = await ensure(await newRuntimeChat())
  expect(runtime).toMatchObject({ failure: 'no_host', hostWake: 'starting' })
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
  expect(await queuedReconciles(hostId)).toBe(1)
  expect(await ensure(await newRuntimeChat())).toMatchObject({ hostWake: 'starting' })
  expect(await queuedReconciles(hostId)).toBe(1)
  await reconcile(hostId)
  expect(fakeCloud.calls.slice(2) as unknown[]).toEqual([
    { action: 'resize', hostId, size: 'large' },
    { action: 'start', hostId },
  ])
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'running',
    machine_size: 'large',
    machine_pending_size: null,
  })
  expect((await periodsOf(hostId)).at(-1)).toEqual({ size: 'large', stoppedAt: null })
})

test('a machine that never pairs is deleted twenty minutes after it started, again until the cloud deletes it, and Try again creates another with a renewed claim', async () => {
  const hostId = await runningCreatedHost()
  await database.$client`
    update runtime_hosts set status = 'expired', claim_expires_at = now() - interval '1 hour',
      machine_state_changed_at = now() - interval '21 minutes' where id = ${hostId}`
  await sweep()
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'failed',
    machine_desired_state: 'absent',
    machine_failure: 'The machine did not connect to Spyria: try again',
  })
  expect(await queuedReconciles(hostId)).toBe(1)
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(
    failedWith('The machine that did not connect is still being deleted: try again in a minute'),
  )
  fakeCloud.refuse('remove', 'EC2 TerminateInstances answered 503: Unavailable')
  await reconcile(hostId, { isLastAttempt: true })
  expect(fakeCloud.states.get(hostId)).toBe('running')
  await sweep()
  expect(await queuedReconciles(hostId)).toBe(0)
  await database.$client`update runtime_hosts set machine_state_changed_at = ${await ago(11)} where id = ${hostId}`
  await sweep()
  expect(await queuedReconciles(hostId)).toBe(1)
  fakeCloud.allow('remove')
  await reconcile(hostId)
  expect(fakeCloud.states.has(hostId)).toBe(false)
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'failed',
    machine_desired_state: 'stopped',
    machine_failure: 'The machine did not connect to Spyria: try again',
  })
  expect((await periodsOf(hostId)).every(({ stoppedAt }) => stoppedAt !== null)).toBe(true)
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  await reconcile(hostId)
  const retried = await hostRow(hostId)
  expect(retried).toMatchObject({ machine_state: 'running', status: 'waiting' })
  expect(await millisecondsAt(hostId, 'claim_expires_at')).toBeGreaterThan(Date.now() + 23 * 3_600_000)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId)).filter((action) => action === 'create')).toHaveLength(2)
  await pairHost(hostId)
  expect((await hostRow(hostId)).status).toBe('online')
})

test('Try again on a host whose machine is still there keeps that machine and its pairing', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  await database.$client`
    update runtime_hosts set machine_state = 'failed', machine_failure = 'The cloud did not answer' where id = ${hostId}`
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  await reconcile(hostId)
  expect(await hostRow(hostId)).toMatchObject({ machine_state: 'running', status: 'online' })
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create'])
  await database.$client`update runtime_hosts set machine_state_changed_at = ${await ago(21)} where id = ${hostId}`
  await sweep()
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
})

test('a prompt sent while a host is wanted stopped is not placed on it and wants it running again: a machine still running is kept, one already stopped starts', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  await makeIdle(hostId)
  await sweep()
  expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
  expect(await ensure(await newRuntimeChat())).toMatchObject({ hostId: null, failure: 'no_host', hostWake: 'starting' })
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create'])
  expect((await hostRow(hostId)).machine_state).toBe('running')

  await database.$client`
    update runtime_hosts set machine_state = 'stopping', machine_desired_state = 'stopped' where id = ${hostId}`
  fakeCloud.states.set(hostId, 'stopped')
  expect(await ensure(await newRuntimeChat())).toMatchObject({ hostId: null, hostWake: 'starting' })
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'start'])
  expect((await hostRow(hostId)).machine_state).toBe('running')
  expect((await periodsOf(hostId)).filter(({ stoppedAt }) => stoppedAt === null)).toHaveLength(1)
})

test('a prompt that wakes a host brings forward a reconcile waiting to retry with fresh attempts, while the sweep’s retry leaves it waiting', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  await makeIdle(hostId)
  await sweep()
  const waitingToRetry = () =>
    database.$client`
      update jobs set attempts = 4, run_at = now() + interval '5 minutes'
      where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}`
  const queuedReconcile = async () => {
    const [job] = await database.$client<{ attempts: number; isDue: boolean }[]>`
      select attempts, run_at <= now() as "isDue" from jobs
      where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}`
    return job
  }
  await waitingToRetry()
  await database.$client`update runtime_hosts set machine_state = 'stopping' where id = ${hostId}`
  await database.$client`update runtime_hosts set machine_state_changed_at = ${await ago(11)} where id = ${hostId}`
  await sweep()
  expect(await queuedReconcile()).toEqual({ attempts: 4, isDue: false })
  expect(await ensure(await newRuntimeChat())).toMatchObject({ hostWake: 'starting' })
  expect(await queuedReconciles(hostId)).toBe(1)
  expect(await queuedReconcile()).toEqual({ attempts: 0, isDue: true })
})

test('a chat whose runtime is on a host going down waits for the host to wake instead of starting there, and starts once it runs', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  const chat = await newRuntimeChat()
  const placed = await ensure(chat)
  expect(placed).toMatchObject({ hostId, state: 'creating' })
  await database.$client`update runtimes set state = 'stopped' where id = ${placed.id}`
  await database.$client`
    update runtime_hosts set machine_state = 'stopping', machine_desired_state = 'stopped' where id = ${hostId}`
  expect(await ensure(chat)).toMatchObject({ id: placed.id, state: 'stopped', hostWake: 'starting' })
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
  expect(await queuedJobs('runtime.start')).toEqual([])
  await database.$client`update runtime_hosts set machine_state = 'running' where id = ${hostId}`
  expect(await ensure(chat)).toMatchObject({ id: placed.id, state: 'starting', hostWake: 'none' })
  expect(await queuedJobs('runtime.start')).toEqual([{ payload: { runtimeId: placed.id } }])
})

test('restart stops the machine and starts it at a new size while no chat runs, and is refused while the host is not running', async () => {
  const hostId = await runningCreatedHost()
  await mutate(aliceInAcme, 'runtime.editCreatedHost', {
    workspaceId: acme,
    hostId,
    size: 'medium',
    idleStopMinutes: 60,
  })
  expect(await mutate(aliceInAcme, 'runtime.restartCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  expect((await hostRow(hostId)).machine_desired_state).toBe('restarted')
  expect(await queuedReconciles(hostId)).toBe(1)
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'stop', 'resize', 'start'])
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'running',
    machine_desired_state: 'running',
    machine_size: 'medium',
  })
  expect((await periodsOf(hostId)).map(({ size, stoppedAt }) => [size, stoppedAt === null])).toEqual([
    ['small', false],
    ['medium', true],
  ])
  await database.$client`update runtime_hosts set machine_state = 'stopped' where id = ${hostId}`
  expect(await mutate(aliceInAcme, 'runtime.restartCreatedHost', { workspaceId: acme, hostId })).toEqual(
    failedWith('Restart a host only while it runs and no chat runs on it'),
  )
})

test('creating, editing, starting, restarting and removing a created host each write an audit event by the admin, and a refused change writes none', async () => {
  const hostId = await stoppedCreatedHost()
  expect(await mutate(bobInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toMatchObject({
    error: 'app',
  })
  expect(
    await mutate(aliceInAcme, 'runtime.editCreatedHost', {
      workspaceId: acme,
      hostId,
      size: 'medium',
      idleStopMinutes: null,
    }),
  ).toEqual(succeeded)
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  await reconcile(hostId)
  expect(await mutate(aliceInAcme, 'runtime.restartCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  expect(await mutate(aliceInAcme, 'runtime.removeHost', { workspaceId: acme, hostId, deleteRuntimes: true })).toEqual(
    succeeded,
  )
  const hostEvents = (await workspaceEventsOf(database)).filter((event) => event.payload.hostId === hostId)
  expect(hostEvents).toEqual([
    {
      type: 'runtime_host.created',
      actorId: alice,
      payload: { hostId, name: 'Team host', size: 'small', idleStopMinutes: 60 },
    },
    {
      type: 'runtime_host.edited',
      actorId: alice,
      payload: { hostId, name: 'Team host', size: 'medium', idleStopMinutes: null },
    },
    { type: 'runtime_host.started', actorId: alice, payload: { hostId, name: 'Team host' } },
    { type: 'runtime_host.restarted', actorId: alice, payload: { hostId, name: 'Team host' } },
    { type: 'runtime_host.removed', actorId: alice, payload: { hostId, name: 'Team host', deleteRuntimes: true } },
  ])
})

test('a member and the admin of another workspace cannot edit, start, restart or remove a created host', async () => {
  const hostId = await runningCreatedHost()
  for (const member of [bobInAcme, aliceInGlobex]) {
    expect(
      await mutate(member, 'runtime.editCreatedHost', {
        workspaceId: acme,
        hostId,
        size: 'large',
        idleStopMinutes: 60,
      }),
    ).toMatchObject({ error: 'app' })
    expect(await mutate(member, 'runtime.restartCreatedHost', { workspaceId: acme, hostId })).toMatchObject({
      error: 'app',
    })
    expect(await mutate(member, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toMatchObject({
      error: 'app',
    })
    expect(
      await mutate(member, 'runtime.removeHost', { workspaceId: acme, hostId, deleteRuntimes: false }),
    ).toMatchObject({ error: 'app' })
  }
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'running',
    machine_desired_state: 'running',
    machine_pending_size: null,
    removed_at: null,
  })
})

test('removing a created host deletes its machine with its runtimes, fails its job while the cloud refuses so it is retried, and ends its hours', async () => {
  const hostId = await runningCreatedHost()
  const socket = await pairHost(hostId)
  expect(await mutate(aliceInAcme, 'runtime.removeHost', { workspaceId: acme, hostId, deleteRuntimes: false })).toEqual(
    succeeded,
  )
  expect(await hostRow(hostId)).toMatchObject({ delete_runtimes_on_removal: true, machine_desired_state: 'absent' })
  expect((await hostRow(hostId)).removed_at).not.toBeNull()
  expect(await queuedReconciles(hostId)).toBe(1)
  fakeCloud.refuse('remove', 'EC2 TerminateInstances answered 503: Unavailable')
  await expect(reconcile(hostId, { isLastAttempt: true })).rejects.toThrow()
  expect(fakeCloud.states.get(hostId)).toBe('running')
  fakeCloud.allow('remove')
  await reconcile(hostId)
  expect(fakeCloud.states.has(hostId)).toBe(false)
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  expect((await periodsOf(hostId)).every(({ stoppedAt }) => stoppedAt !== null)).toBe(true)
  socket.close()
})

test('the sweep records a created host stopped outside Spyria as wanted stopped, and creates again one deleted outside Spyria, which pairs again', async () => {
  const offlineForAnHour = (hostId: string) =>
    database.$client`
      update runtime_hosts set status = 'offline', last_seen_at = now() - interval '1 hour',
        machine_state_changed_at = now() - interval '1 hour' where id = ${hostId}`
  const hostId = await runningCreatedHost()
  ;(await pairHost(hostId)).close()
  await waitFor(async () => (await hostRow(hostId)).status === 'offline')
  await offlineForAnHour(hostId)
  fakeCloud.states.set(hostId, 'stopped')
  await sweep()
  expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
  await reconcile(hostId)
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  expect((await periodsOf(hostId)).every(({ stoppedAt }) => stoppedAt !== null)).toBe(true)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create'])

  await database.$client`
    update runtime_hosts set machine_state = 'running', machine_desired_state = 'running' where id = ${hostId}`
  await offlineForAnHour(hostId)
  fakeCloud.states.delete(hostId)
  await sweep()
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'create'])
  expect(await hostRow(hostId)).toMatchObject({ machine_state: 'running', status: 'waiting', token_hash: null })
  await pairHost(hostId)
  expect((await hostRow(hostId)).status).toBe('online')
})

test('a created host still running whose host has been silent for more than two hours is stopped, and one silent for less is left running', async () => {
  const silentFor = (hostId: string, minutes: number) =>
    database.$client`
      update runtime_hosts set status = 'offline', last_seen_at = now() - make_interval(mins => ${minutes}),
        machine_state_changed_at = now() - interval '5 hours' where id = ${hostId}`
  const hostId = await runningCreatedHost()
  ;(await pairHost(hostId)).close()
  await waitFor(async () => (await hostRow(hostId)).status === 'offline')
  await silentFor(hostId, 100)
  await onTimeSweepWatchingForADay()
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
  await silentFor(hostId, 130)
  await onTimeSweepWatchingForADay()
  expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'stop'])
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  expect((await periodsOf(hostId)).every(({ stoppedAt }) => stoppedAt !== null)).toBe(true)
})

test('when Spyria could not watch hosts (down, restarted, or its database or worker stalled), its late sweep gives created hosts two hours to come back, and the next sweeps carry that on', async () => {
  const hostId = await runningCreatedHost()
  ;(await pairHost(hostId)).close()
  await waitFor(async () => (await hostRow(hostId)).status === 'offline')
  const silentForThreeHours = (status: 'offline' | 'online') =>
    database.$client`
      update runtime_hosts set status = ${status}, last_seen_at = now() - interval '3 hours',
        machine_state_changed_at = now() - interval '5 hours' where id = ${hostId}`
  const nextSweepWatch = async () => {
    const [next] = await database.$client<{ payload: { watchingHostsSince: number; dueAt: number } }[]>`
      select payload from jobs where workspace_id = ${acme} and type = 'runtime.sweep' and state = 'queued'
      order by run_at desc limit 1`
    return next?.payload
  }
  await silentForThreeHours('offline')
  await database.$client`delete from jobs where workspace_id = ${acme} and type = 'runtime.sweep' and state = 'queued'`
  const sweptLateAt = Date.now()
  await sweepWith({ watchingHostsSince: Date.now() - 24 * 60 * 60_000, dueAt: Date.now() - 60 * 60_000 })
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
  const carriedOn = await nextSweepWatch()
  expect(carriedOn?.watchingHostsSince).toBeGreaterThanOrEqual(sweptLateAt)
  await silentForThreeHours('online')
  await sweep()
  expect(await hostRow(hostId)).toMatchObject({ status: 'offline', machine_desired_state: 'running' })
  if (!carriedOn) throw new Error('No sweep was queued')
  await sweepWith({ ...carriedOn, dueAt: Date.now() })
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
  await onTimeSweepWatchingForADay()
  expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
})

test('a machine powered off from inside, still billed, is started when wanted running and deallocated when wanted stopped', async () => {
  const hostId = await runningCreatedHost()
  fakeCloud.states.set(hostId, 'poweredOff')
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'start'])
  expect((await hostRow(hostId)).machine_state).toBe('running')
  fakeCloud.states.set(hostId, 'poweredOff')
  await database.$client`
    update runtime_hosts set status = 'offline', last_seen_at = now() - interval '1 hour',
      machine_state_changed_at = now() - interval '1 hour' where id = ${hostId}`
  await sweep()
  expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
  await reconcile(hostId)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'start', 'stop'])
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
})

test('a purge retries one failed reconcile per host and drops the older ones, so the one queued job per host holds', async () => {
  const stark = toWorkspaceId('workspace-stark')
  await addWorkspaceWithAdmin(database, stark, 'Stark', alice)
  await deleteWorkspace(stark)
  for (const [id, minutes] of [
    ['older', 20],
    ['newer', 10],
  ] as const)
    await database.$client`
      insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, serial_key, finished_at)
      values (${stark}, ${id}, 'runtime.machine_reconcile', '{"hostId":"gone-host"}'::jsonb, now(), 5, 'failed',
        'created-host/gone-host', now() - make_interval(mins => ${minutes}))`
  await workspaceJob(stark, 'workspace.purge', { stage: 'delete' })
  const reconciles = await database.$client<{ id: string; state: string }[]>`
    select id, state from jobs where workspace_id = ${stark} and type = 'runtime.machine_reconcile'`
  expect([...reconciles]).toEqual([{ id: 'newer', state: 'queued' }])
})

test('deleting a workspace wants its created hosts stopped, and its purge deletes their machines', async () => {
  const wayne = toWorkspaceId('workspace-wayne')
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  const { body } = await createHost({ workspaceId: wayne, userId: alice })
  const hostId = String(body?.id)
  await reconcile(hostId, { workspace: wayne })
  await deleteWorkspace(wayne)
  await workspaceJob(wayne, 'workspace.halt')
  expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
  await reconcile(hostId, { workspace: wayne })
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  await workspaceJob(wayne, 'workspace.purge', { stage: 'release' })
  expect((await hostRow(hostId)).removed_at).not.toBeNull()
  expect(await queuedReconciles(hostId)).toBe(1)
  await reconcile(hostId, { workspace: wayne })
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'stop', 'remove', 'remove'])
  expect(fakeCloud.states.has(hostId)).toBe(false)
})

test('a workspace closed while its host is being created gets that machine stopped once the cloud has made it', async () => {
  const oscorp = toWorkspaceId('workspace-oscorp')
  await addWorkspaceWithAdmin(database, oscorp, 'Oscorp', alice)
  const { body } = await createHost({ workspaceId: oscorp, userId: alice })
  const hostId = String(body?.id)
  await deleteWorkspace(oscorp)
  fakeCloud.whileCreating(async () => {
    await workspaceJob(oscorp, 'workspace.halt')
    expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
  })
  await reconcile(hostId, { workspace: oscorp })
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'stop'])
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  expect(await periodsOf(hostId)).toEqual([])
})

test('admins read this month’s machine hours per size; a member does not', async () => {
  const hostId = await runningCreatedHost()
  await database.$client`
    update created_host_periods set started_at = now() - interval '30 minutes' where host_id = ${hostId}`
  const { status, body } = await requestAs(aliceInAcme, 'GET', '/api/runtime-hosts/created/hours')
  expect(status).toBe(200)
  const hours = body?.hours as { size: string; hours: number }[]
  expect(hours.map(({ size }) => size)).toEqual(['small'])
  expect(hours[0]?.hours).toBeCloseTo(0.5, 1)
  expect((await requestAs(bobInAcme, 'GET', '/api/runtime-hosts/created/hours')).status).toBe(403)
})

test('a created host’s claim code is in no job payload and no log', async () => {
  const console = captureConsole()
  const hostId = await createdHostId()
  fakeCloud.refuse('create', 'EC2 RunInstances answered 400: Blocked')
  await reconcile(hostId, { isLastAttempt: true })
  const code = await claimCodeOf({ workspaceId: acme, hostId })
  const payloads = await database.$client`select payload::text as payload from jobs where workspace_id = ${acme}`
  expect(payloads.some(({ payload }) => String(payload).includes(code))).toBe(false)
  expect(console.logged()).not.toContain(code)
  console.restore()
})

test('suspending a workspace stops its created hosts and keeps them, and resuming starts again only those kept on', async () => {
  const workspaces = [
    { id: toWorkspaceId('workspace-wayne-suspended'), name: 'Wayne', idleStopMinutes: null },
    { id: toWorkspaceId('workspace-oscorp-suspended'), name: 'Oscorp', idleStopMinutes: 60 },
  ]
  const hostIds: string[] = []
  for (const { id, name, idleStopMinutes } of workspaces) {
    await addWorkspaceWithAdmin(database, id, name, alice)
    const { body } = await createHost({ workspaceId: id, userId: alice }, { ...hostRequest, idleStopMinutes })
    const hostId = String(body?.id)
    hostIds.push(hostId)
    await reconcile(hostId, { workspace: id })
    expect(await suspendWorkspaceByOperator(database, { workspaceId: id, confirmedName: name })).toEqual({
      status: 'suspended',
    })
    await workspaceJob(id, 'workspace.halt')
    expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
    await reconcile(hostId, { workspace: id })
    expect(await hostRow(hostId)).toMatchObject({ machine_state: 'stopped', removed_at: null })
  }
  for (const { id, name } of workspaces)
    expect(await resumeWorkspaceByOperator(database, { workspaceId: id, confirmedName: name })).toEqual({
      status: 'resumed',
    })
  const [keptOn = '', stopsWhenIdle = ''] = hostIds
  expect((await hostRow(keptOn)).machine_desired_state).toBe('running')
  expect((await hostRow(stopsWhenIdle)).machine_desired_state).toBe('stopped')
  await reconcile(keptOn, { workspace: workspaces[0]?.id })
  expect(fakeCloud.actionsOn(toRuntimeHostId(keptOn))).toEqual(['create', 'stop', 'start'])
  expect(fakeCloud.actionsOn(toRuntimeHostId(stopsWhenIdle))).toEqual(['create', 'stop'])
})

test('resuming a suspended workspace that is being removed is refused and leaves its created hosts stopped', async () => {
  const gotham = toWorkspaceId('workspace-gotham-suspended')
  await addWorkspaceWithAdmin(database, gotham, 'Gotham', alice)
  const { body } = await createHost({ workspaceId: gotham, userId: alice }, { ...hostRequest, idleStopMinutes: null })
  const hostId = String(body?.id)
  await reconcile(hostId, { workspace: gotham })
  expect(await suspendWorkspaceByOperator(database, { workspaceId: gotham, confirmedName: 'Gotham' })).toEqual({
    status: 'suspended',
  })
  await workspaceJob(gotham, 'workspace.halt')
  await reconcile(hostId, { workspace: gotham })
  await deleteWorkspace(gotham)
  const reconcilesBefore = await queuedReconciles(hostId)
  expect(await resumeWorkspaceByOperator(database, { workspaceId: gotham, confirmedName: 'Gotham' })).toEqual({
    status: 'being_removed',
  })
  expect((await hostRow(hostId)).machine_desired_state).toBe('stopped')
  expect(await queuedReconciles(hostId)).toBe(reconcilesBefore)
  expect(fakeCloud.actionsOn(toRuntimeHostId(hostId))).toEqual(['create', 'stop'])
})

test('a halt that starts while the workspace is being resumed waits for the resume, then leaves the hosts it woke running', async () => {
  const metropolis = toWorkspaceId('workspace-metropolis-suspended')
  await addWorkspaceWithAdmin(database, metropolis, 'Metropolis', alice)
  const { body } = await createHost(
    { workspaceId: metropolis, userId: alice },
    { ...hostRequest, idleStopMinutes: null },
  )
  const hostId = String(body?.id)
  await reconcile(hostId, { workspace: metropolis })
  await suspendWorkspaceByOperator(database, { workspaceId: metropolis, confirmedName: 'Metropolis' })
  await workspaceJob(metropolis, 'workspace.halt')
  await reconcile(hostId, { workspace: metropolis })
  let halting: Promise<unknown> | undefined
  await database.$client.begin(async (resuming) => {
    await resuming`select 1 from workspaces where workspace_id = ${metropolis} for update`
    halting = workspaceJob(metropolis, 'workspace.halt')
    await waitFor(() => waitingOnLock(database))
    await resuming`update workspaces set suspended_at = null where workspace_id = ${metropolis}`
    await resuming`update runtime_hosts set machine_desired_state = 'running' where id = ${hostId}`
  })
  await halting
  expect((await hostRow(hostId)).machine_desired_state).toBe('running')
})
