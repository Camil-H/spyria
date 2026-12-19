import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { schema } from '@spyria/db/zero'
import type { Job } from '@spyria/db/zero-queries'
import { type ChatId, chatId, defaultDeployment, workspaceId as toWorkspaceId, type WorkspaceId } from '@spyria/kernel'
import {
  createRuntimeJobs,
  createRuntimeTransactor,
  ensureRuntimeRunning,
  hostUpdateCommandOf,
} from '@spyria/runtime/server'
import { createWorkspaceJobs } from '@spyria/workspace/server'
import { createApp } from '../app.ts'
import { claimCodeOfCreatedHosts } from '../machines/created-host-settings.ts'
import { createdHostSettingsFor, createFakeMachineCloud } from '../testing/fake-machine-cloud.ts'
import {
  acme,
  addWorkspaceWithAdmin,
  alice,
  aliceInAcme,
  bobInAcme,
  captureConsole,
  failedWith,
  globex,
  openSharedTestApp,
  rejectionOf,
  requestMutation,
  sessionTokenOf,
  succeeded,
  testAuthSettings,
  testSecretsKeyring,
  testSpyriaAgentImage,
  waitFor,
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
const runJob = async (
  type: string,
  hostId: string,
  {
    isLastAttempt = false,
    thenStart = false,
    workspace = acme,
  }: { isLastAttempt?: boolean; thenStart?: boolean; workspace?: WorkspaceId } = {},
) => {
  const handler = runtimeJobs[type as keyof typeof runtimeJobs]
  const job: Job = {
    workspaceId: workspace,
    payload: { hostId, ...(thenStart && { thenStart }) },
    isLastAttempt,
    isRetry: false,
    transact: (work) => zeroDatabase.transaction(work),
  }
  await handler(job)
}
const sweep = () =>
  runtimeJobs['runtime.sweep']({
    workspaceId: acme,
    payload: {},
    isLastAttempt: false,
    isRetry: false,
    transact: (work) => zeroDatabase.transaction(work),
  })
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
  await runJob('runtime.machine_create', hostId)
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

test('an admin creates a host: Spyria starts a machine in its cloud with a claim code derived for that host, whose hash only is stored, and the machine pairs with it', async () => {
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
    machine_size: 'small',
    idle_stop_minutes: 60,
    claim_code_hash: sha512(code),
    machine_id: null,
  })
  expect(await queuedJobs('runtime.machine_create')).toEqual([{ payload: { hostId } }])
  const createdAt = ((await hostRow(hostId)).machine_state_changed_at as Date).getTime()
  await runJob('runtime.machine_create', hostId)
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
  expect(await hostRow(hostId)).toMatchObject({ machine_state: 'running', machine_id: `machine-${hostId}` })
  expect(await periodsOf(hostId)).toEqual([{ size: 'small', stoppedAt: null }])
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

test('a failed creation, on its last attempt, shows the cloud’s reason and is tried again with Try again', async () => {
  const hostId = await createdHostId()
  fakeCloud.refuse('create', 'EC2 RunInstances answered 400: InsufficientInstanceCapacity')
  await runJob('runtime.machine_create', hostId, { isLastAttempt: true })
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'failed',
    machine_failure: 'EC2 RunInstances answered 400: InsufficientInstanceCapacity',
  })
  fakeCloud.reset()
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  expect((await hostRow(hostId)).machine_state).toBe('creating')
  await runJob('runtime.machine_create', hostId)
  expect((await hostRow(hostId)).machine_state).toBe('running')
})

test('a running host with no chat running for its idle time stops, and its hours stop counting; a host kept on does not', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  await sweep()
  expect((await hostRow(hostId)).machine_state).toBe('running')
  await makeIdle(hostId)
  await sweep()
  expect((await hostRow(hostId)).machine_state).toBe('stopping')
  await runJob('runtime.machine_stop', hostId)
  expect(fakeCloud.calls.map(({ action }) => action)).toEqual(['create', 'stop'])
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  expect((await periodsOf(hostId)).map(({ stoppedAt }) => stoppedAt !== null)).toEqual([true])

  const keptOn = await createHost(aliceInGlobex, { ...hostRequest, idleStopMinutes: null })
  expect((await hostRow(String(keptOn.body?.id))).idle_stop_minutes).toBeNull()
})

test('a prompt that needs a stopped host starts it and says so, and the size an admin changed applies before it starts', async () => {
  const hostId = await runningCreatedHost()
  await database.$client`update runtime_hosts set machine_state = 'stopped' where id = ${hostId}`
  fakeCloud.states.set(`machine-${hostId}`, 'stopped')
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
  expect(runtime).toMatchObject({ failure: 'no_host', isHostStarting: true })
  expect((await hostRow(hostId)).machine_state).toBe('starting')
  expect(await queuedJobs('runtime.machine_start')).toEqual([{ payload: { hostId } }])
  expect(await ensure(await newRuntimeChat())).toMatchObject({ isHostStarting: true })
  expect(await queuedJobs('runtime.machine_start')).toHaveLength(1)
  await runJob('runtime.machine_start', hostId)
  expect(fakeCloud.calls.slice(1)).toEqual([
    { action: 'resize', machineId: `machine-${hostId}`, size: 'large' },
    { action: 'start', machineId: `machine-${hostId}` },
  ])
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'running',
    machine_size: 'large',
    machine_pending_size: null,
  })
  expect((await periodsOf(hostId)).at(-1)).toEqual({ size: 'large', stoppedAt: null })
})

test('a machine that never pairs is deleted twenty minutes after it started, again until the cloud deletes it, and Try again creates another with a renewed claim and a new create key', async () => {
  const hostId = await runningCreatedHost()
  await database.$client`
    update runtime_hosts set status = 'expired', claim_expires_at = now() - interval '1 hour',
      machine_state_changed_at = now() - interval '21 minutes' where id = ${hostId}`
  await sweep()
  expect(await hostRow(hostId)).toMatchObject({
    machine_state: 'failed',
    machine_failure: 'The machine did not connect to Spyria: try again',
  })
  expect((await periodsOf(hostId)).every(({ stoppedAt }) => stoppedAt !== null)).toBe(true)
  expect(await queuedJobs('runtime.machine_remove')).toEqual([{ payload: { hostId } }])
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(
    failedWith('The machine that did not connect is still being deleted: try again in a minute'),
  )
  fakeCloud.refuse('remove', 'EC2 TerminateInstances answered 503: Unavailable')
  await rejectionOf(runJob('runtime.machine_remove', hostId, { isLastAttempt: true }))
  await database.$client`
    update jobs set state = 'failed' where workspace_id = ${acme} and type = 'runtime.machine_remove'`
  expect((await hostRow(hostId)).machine_id).toBe(`machine-${hostId}`)
  await sweep()
  expect(await queuedJobs('runtime.machine_remove')).toEqual([])
  await database.$client`
    update runtime_hosts set machine_state_changed_at = now() - interval '11 minutes' where id = ${hostId}`
  await sweep()
  expect(await queuedJobs('runtime.machine_remove')).toEqual([{ payload: { hostId } }])
  fakeCloud.allow('remove')
  await runJob('runtime.machine_remove', hostId)
  expect((await hostRow(hostId)).machine_id).toBeNull()
  expect(await mutate(aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  const retried = await hostRow(hostId)
  expect(retried).toMatchObject({ machine_state: 'creating', status: 'waiting' })
  expect((retried.claim_expires_at as Date).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000)
  await runJob('runtime.machine_create', hostId)
  const [first, second] = fakeCloud.calls.flatMap((call) => (call.action === 'create' ? [call.request.createKey] : []))
  expect(second).toBeDefined()
  expect(second).not.toBe(first)
  await pairHost(hostId)
  expect((await hostRow(hostId)).status).toBe('online')
})

test('a prompt sent while a host stops is not placed on it, and turns the host around: its machine stops and starts again, so the host reconnects', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  await makeIdle(hostId)
  await sweep()
  expect((await hostRow(hostId)).machine_state).toBe('stopping')
  const runtime = await ensure(await newRuntimeChat())
  expect(runtime).toMatchObject({ hostId: null, failure: 'no_host', isHostStarting: true })
  expect((await hostRow(hostId)).machine_state).toBe('starting')
  await runJob('runtime.machine_stop', hostId)
  expect((await hostRow(hostId)).machine_state).toBe('starting')
  await runJob('runtime.machine_start', hostId)
  expect(fakeCloud.calls.map(({ action }) => action)).toEqual(['create', 'stop', 'start'])
  expect((await hostRow(hostId)).machine_state).toBe('running')
  expect((await periodsOf(hostId)).filter(({ stoppedAt }) => stoppedAt === null)).toHaveLength(1)
})

test('a chat whose runtime is on a host going down waits for the host to wake instead of starting there, and starts once it runs', async () => {
  const hostId = await runningCreatedHost()
  await pairHost(hostId)
  const chat = await newRuntimeChat()
  const placed = await ensure(chat)
  expect(placed).toMatchObject({ hostId, state: 'creating' })
  await database.$client`update runtimes set state = 'stopped' where id = ${placed.id}`
  await database.$client`update runtime_hosts set machine_state = 'stopping' where id = ${hostId}`
  expect(await ensure(chat)).toMatchObject({ id: placed.id, state: 'stopped', isHostStarting: true })
  expect((await hostRow(hostId)).machine_state).toBe('starting')
  expect(await queuedJobs('runtime.start')).toEqual([])
  await database.$client`update runtime_hosts set machine_state = 'running' where id = ${hostId}`
  expect(await ensure(chat)).toMatchObject({ id: placed.id, state: 'starting', isHostStarting: false })
  expect(await queuedJobs('runtime.start')).toEqual([{ payload: { runtimeId: placed.id } }])
})

test('restart applies a new size at once while no chat runs, and is refused while the host is not running', async () => {
  const hostId = await runningCreatedHost()
  await mutate(aliceInAcme, 'runtime.editCreatedHost', {
    workspaceId: acme,
    hostId,
    size: 'medium',
    idleStopMinutes: 60,
  })
  expect(await mutate(aliceInAcme, 'runtime.restartCreatedHost', { workspaceId: acme, hostId })).toEqual(succeeded)
  expect(await queuedJobs('runtime.machine_stop')).toEqual([{ payload: { hostId, thenStart: true } }])
  await runJob('runtime.machine_stop', hostId, { thenStart: true })
  expect((await hostRow(hostId)).machine_state).toBe('starting')
  await runJob('runtime.machine_start', hostId)
  expect(await hostRow(hostId)).toMatchObject({ machine_state: 'running', machine_size: 'medium' })
  await database.$client`update runtime_hosts set machine_state = 'stopped' where id = ${hostId}`
  expect(await mutate(aliceInAcme, 'runtime.restartCreatedHost', { workspaceId: acme, hostId })).toEqual(
    failedWith('Restart a host only while it runs and no chat runs on it'),
  )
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
    machine_pending_size: null,
    removed_at: null,
  })
})

test('removing a created host deletes its machine with its runtimes, refuses its next hello, and ends its hours', async () => {
  const hostId = await runningCreatedHost()
  const socket = await pairHost(hostId)
  expect(await mutate(aliceInAcme, 'runtime.removeHost', { workspaceId: acme, hostId, deleteRuntimes: false })).toEqual(
    succeeded,
  )
  expect(await hostRow(hostId)).toMatchObject({ delete_runtimes_on_removal: true })
  expect((await hostRow(hostId)).removed_at).not.toBeNull()
  await runJob('runtime.machine_remove', hostId)
  expect(fakeCloud.calls.at(-1)).toEqual({ action: 'remove', machineId: `machine-${hostId}` })
  expect((await hostRow(hostId)).machine_id).toBeNull()
  expect((await periodsOf(hostId)).every(({ stoppedAt }) => stoppedAt !== null)).toBe(true)
  socket.close()
})

test('a created host stopped outside Spyria is recorded as stopped by the sweep, and its hours stop counting', async () => {
  const stoppedOutside = await runningCreatedHost()
  await database.$client`
    update runtime_hosts set status = 'offline', last_seen_at = now() - interval '1 hour',
      machine_state_changed_at = now() - interval '1 hour' where id = ${stoppedOutside}`
  fakeCloud.states.set(`machine-${stoppedOutside}`, 'stopped')
  await sweep()
  expect((await hostRow(stoppedOutside)).machine_state).toBe('stopped')
  expect((await periodsOf(stoppedOutside)).every(({ stoppedAt }) => stoppedAt !== null)).toBe(true)
})

test('deleting a workspace stops its created hosts, and its purge deletes them', async () => {
  const wayne = toWorkspaceId('workspace-wayne')
  await addWorkspaceWithAdmin(database, wayne, 'Wayne', alice)
  const { body } = await createHost({ workspaceId: wayne, userId: alice })
  const hostId = String(body?.id)
  await runJob('runtime.machine_create', hostId, { workspace: wayne })
  await deleteWorkspace(wayne)
  await workspaceJob(wayne, 'workspace.halt')
  expect((await hostRow(hostId)).machine_state).toBe('stopping')
  await runJob('runtime.machine_stop', hostId, { workspace: wayne })
  expect((await hostRow(hostId)).machine_state).toBe('stopped')
  await workspaceJob(wayne, 'workspace.purge', { stage: 'release' })
  expect((await hostRow(hostId)).removed_at).not.toBeNull()
  expect(await queuedJobs('runtime.machine_remove', wayne)).toEqual([{ payload: { hostId } }])
  await runJob('runtime.machine_remove', hostId, { workspace: wayne })
  expect(fakeCloud.calls.at(-1)).toEqual({ action: 'remove', machineId: `machine-${hostId}` })
})

test('a workspace closed while its host is being created gets that machine stopped once the cloud has made it', async () => {
  const oscorp = toWorkspaceId('workspace-oscorp')
  await addWorkspaceWithAdmin(database, oscorp, 'Oscorp', alice)
  const { body } = await createHost({ workspaceId: oscorp, userId: alice })
  const hostId = String(body?.id)
  await deleteWorkspace(oscorp)
  fakeCloud.whileCreating(async () => {
    await workspaceJob(oscorp, 'workspace.halt')
    expect(await hostRow(hostId)).toMatchObject({
      machine_state: 'failed',
      machine_failure: 'The workspace was closed',
    })
  })
  await runJob('runtime.machine_create', hostId, { workspace: oscorp })
  expect(await hostRow(hostId)).toMatchObject({ machine_state: 'stopping', machine_id: `machine-${hostId}` })
  expect(await queuedJobs('runtime.machine_stop', oscorp)).toContainEqual({ payload: { hostId } })
  await runJob('runtime.machine_stop', hostId, { workspace: oscorp })
  expect(fakeCloud.calls.map(({ action }) => action)).toEqual(['create', 'stop'])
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
  await runJob('runtime.machine_create', hostId, { isLastAttempt: true })
  const code = await claimCodeOf({ workspaceId: acme, hostId })
  const payloads = await database.$client`select payload::text as payload from jobs where workspace_id = ${acme}`
  expect(payloads.some(({ payload }) => String(payload).includes(code))).toBe(false)
  expect(console.logged()).not.toContain(code)
  console.restore()
})
