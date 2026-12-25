import { afterAll, afterEach, expect, test } from 'bun:test'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { schema } from '@spyria/db/zero'
import { createZeroStore } from '@spyria/db/zero-store'
import { type ChatId, chatId, defaultHarness, minimumHostProtocol, runtimeHostId } from '@spyria/kernel'
import {
  createRuntimeJobs,
  createRuntimeTransactor,
  ensureRuntimeRunning,
  expireSignIn,
  HostDisconnected,
  retryRuntime,
  stopChatRuntime,
  touchRuntime,
} from '@spyria/runtime/server'
import { websocket } from 'hono/bun'
import { createApp } from '../app.ts'
import { secretsKeyringOf } from '../auth/secret-box.ts'
import { maximumJobAttempts, startJobWorker } from '../job-worker.ts'
import { resumeWorkspaceByOperator, suspendWorkspaceByOperator } from '../operator/instance-workspaces.ts'
import {
  acme,
  alice,
  aliceInAcme,
  bob,
  captureConsole,
  createFakeHosts,
  type FakeHost,
  globex,
  openSharedTestApp,
  openZeroStore,
  requestMutation,
  succeeded,
  testAuthSettings,
  testSecretsKey,
  testSecretsKeyring,
  testSpyriaAgentImage,
  waitFor,
  waitingOnLock,
} from '../testing/testing.ts'
import { createRuntimeHostGateway } from './gateway.ts'

const { database } = await openSharedTestApp()
const gateway = createRuntimeHostGateway({
  secretsKeyring: secretsKeyringOf('rotated-integration-secrets-key-0123456789', [testSecretsKey]),
  databases: () => [database],
  spyriaAgentImage: testSpyriaAgentImage,
})
const app = createApp({ database, ...testAuthSettings, runtimeHosts: gateway })
const server = Bun.serve({ port: 0, fetch: app.fetch, websocket })
const worker = startJobWorker(database, {
  pollIntervalMilliseconds: 5,
  retryDelayMilliseconds: 300,
  cleanupRetryDelayMilliseconds: 300,
  maximumCleanupRetryDelayMilliseconds: 1200,
  sandboxProvider: gateway.sandboxProvider,
  spyriaAgentImage: testSpyriaAgentImage,
})
const zeroDatabase = zeroDrizzle(schema, database)
const runtimeJobs = createRuntimeJobs(gateway.sandboxProvider)
const { fakeHost, disconnectFakeHosts } = createFakeHosts({ port: Number(server.port), database })
afterEach(disconnectFakeHosts)
afterAll(async () => {
  await worker.stop()
  void server.stop(true)
})

const newRuntimeChat = async (name = 'Runtime chat', readerId?: string, harness: string | null = null) => {
  const id = `chat-${crypto.randomUUID()}`
  await database.$client`
    insert into chats (workspace_id, id, type, visibility, owner_kind, owner_user_id, name, local_session, harness, archived, created_at)
    values (${acme}, ${id}, 'runtime', 'private', 'user', ${alice}, ${name}, ${harness !== null}, ${harness}, false, now())`
  for (const [memberId, roleId] of [[alice, 'owner'], ...(readerId ? [[readerId, 'reader']] : [])] as const)
    await database.$client`
      insert into chat_participants (workspace_id, chat_id, user_id, role_id) values (${acme}, ${id}, ${memberId}, ${roleId})`
  return chatId(id)
}

const ensure = (chat: ChatId, spyriaAgentImage = testSpyriaAgentImage) =>
  zeroDatabase.transaction((tx) =>
    ensureRuntimeRunning(
      { transactor: createRuntimeTransactor(tx), spyriaAgentImage },
      { workspaceId: acme, chatId: chat, id: crypto.randomUUID(), now: Date.now() },
    ),
  )
const touch = (chat: ChatId) =>
  zeroDatabase.transaction((tx) =>
    touchRuntime({ transactor: createRuntimeTransactor(tx) }, { workspaceId: acme, chatId: chat, now: Date.now() }),
  )
const sweep = () =>
  runtimeJobs['runtime.sweep']({
    workspaceId: acme,
    payload: {},
    isLastAttempt: false,
    transact: (work) => zeroDatabase.transaction(work),
  })
const retry = (chat: ChatId) =>
  zeroDatabase.transaction((tx) =>
    retryRuntime(
      { transactor: createRuntimeTransactor(tx), spyriaAgentImage: testSpyriaAgentImage },
      { workspaceId: acme, chatId: chat, id: crypto.randomUUID(), now: Date.now() },
    ),
  )
const harnessCommands = (host: { commands: { op: string }[] }) =>
  host.commands.filter(({ op }) => ['create', 'installed', 'install', 'start'].includes(op)).map(({ op }) => op)
const newMachine = async () => {
  await database.$client`update runtime_hosts set removed_at = now() where owner_id = ${alice} and removed_at is null`
  return fakeHost('Machine', { ownerId: alice })
}
const runtimeOf = async (chat: ChatId) => {
  const [row] = await database.$client`select * from runtimes where chat_id = ${chat}`
  if (!row) throw new Error(`No runtime for ${chat}`)
  return row
}
const runtimeIn = (chat: ChatId, state: string) =>
  waitFor(async () => (await database.$client`select state from runtimes where chat_id = ${chat}`)[0]?.state === state)
const runningRuntime = async (chat: ChatId) => {
  await ensure(chat)
  await runtimeIn(chat, 'running')
  return runtimeOf(chat)
}
const idleFor = (chat: ChatId, interval: string) =>
  database.$client`update runtimes set last_active_at = now() - ${interval}::interval where chat_id = ${chat}`
const stoppedRuntime = async (chat: ChatId) => {
  const runtime = await runningRuntime(chat)
  await idleFor(chat, '2 hours')
  await sweep()
  await runtimeIn(chat, 'stopped')
  return runtime
}
const archive = (chat: ChatId) =>
  requestMutation(app, database, aliceInAcme, 'workspace.archiveChat', { workspaceId: acme, chatId: chat })
const jobsOf = async (type: string, runtimeId: string) =>
  [...(await database.$client`select * from jobs where type = ${type}`)].filter(
    (job) => job.payload.runtimeId === runtimeId,
  )

test('ensureRuntimeRunning places a runtime on the least-loaded online host, creates, starts and waits for ready', async () => {
  const firstHost = await fakeHost('First host')
  const secondHost = await fakeHost('Second host')
  const firstChat = await newRuntimeChat()
  const secondChat = await newRuntimeChat()
  const placed = await ensure(firstChat)
  expect(placed).toMatchObject({ state: 'creating', failure: null })
  const loadedHost = placed.hostId === firstHost.id ? firstHost : secondHost
  const idleHost = loadedHost === firstHost ? secondHost : firstHost

  const runtime = await runningRuntime(secondChat)
  expect(runtime).toMatchObject({ host_id: idleHost.id, image: testSpyriaAgentImage, state: 'running', failure: null })
  expect(idleHost.lifecycleCommands()).toEqual(['create', 'start'])
  const created = idleHost.commands.find((command) => command.op === 'create')
  expect(created).toMatchObject({ runtimeId: runtime.id, image: testSpyriaAgentImage })
  expect(created?.apiKey).toBe(gateway.sandboxProvider.apiKeyOf({ workspaceId: acme, runtimeId: runtime.id }))
  await runtimeIn(firstChat, 'running')
})

test("a runtime on a workspace host or on a machine only ever gets Spyria's content ID, and no Spyria image fails the placement with no_image", async () => {
  const workspaceHost = await fakeHost('Workspace host')
  const machine = await fakeHost('Machine', { ownerId: alice })
  const machineChat = chatId(`chat-${crypto.randomUUID()}`)
  await database.$client`
    insert into chats (workspace_id, id, type, visibility, owner_kind, owner_user_id, name, local_session, harness, archived, created_at)
    values (${acme}, ${machineChat}, 'runtime', 'private', 'user', ${alice}, 'Machine chat', true, ${defaultHarness}, false, now())`
  const hostChat = await newRuntimeChat()
  for (const chat of [machineChat, hostChat])
    expect(await ensure(chat, '')).toMatchObject({ state: 'failed', failure: 'no_image', hostId: null })
  expect(await ensure(machineChat)).toMatchObject({
    state: 'creating',
    hostId: machine.id,
    image: testSpyriaAgentImage,
  })
  expect(await ensure(hostChat)).toMatchObject({
    state: 'creating',
    hostId: workspaceHost.id,
    image: testSpyriaAgentImage,
  })
  await runtimeIn(machineChat, 'running')
  await runtimeIn(hostChat, 'running')
  for (const host of [workspaceHost, machine]) {
    const images = host.commands.flatMap(({ op, image }) => (image ? [`${op} ${image}`] : []))
    expect(images.toSorted()).toEqual([`create ${testSpyriaAgentImage}`, `prepare ${testSpyriaAgentImage}`])
  }
})

test('placement fails with no_host, then no_capacity, and a later call after a host comes online creates afresh; a machine is never used', async () => {
  await database.$client`update runtime_hosts set removed_at = now() where owner_id = ${alice} and removed_at is null`
  const machine = await fakeHost('Machine', { ownerId: alice })
  const homelessChat = await newRuntimeChat()
  const failed = await ensure(homelessChat)
  expect(failed).toMatchObject({ state: 'failed', failure: 'no_host', hostId: null })
  expect(await jobsOf('runtime.create', failed.id)).toEqual([])

  const smallHost = await fakeHost('Small host', { memoryGibibytes: 3 })
  await runningRuntime(await newRuntimeChat())
  expect(await ensure(await newRuntimeChat())).toMatchObject({ state: 'failed', failure: 'no_capacity' })

  const roomyHost = await fakeHost('Roomy host')
  const retried = await ensure(homelessChat)
  expect(retried).toMatchObject({ state: 'creating', hostId: roomyHost.id })
  expect(retried.id).not.toBe(failed.id)
  await runtimeIn(homelessChat, 'running')
  expect(smallHost.lifecycleCommands()).toEqual(['create', 'start'])
  expect(machine.lifecycleCommands()).toEqual([])
})

test('placement on a host that is online but below the minimum protocol fails with host_out_of_date, and creates on it once it is up to date', async () => {
  const host = await fakeHost('Old host')
  await database.$client`update runtime_hosts set protocol_version = ${minimumHostProtocol - 1} where id = ${host.id}`
  const chat = await newRuntimeChat()
  const failed = await ensure(chat)
  expect(failed).toMatchObject({ state: 'failed', failure: 'host_out_of_date', hostId: null })
  expect(await jobsOf('runtime.create', failed.id)).toEqual([])

  await database.$client`update runtime_hosts set protocol_version = ${minimumHostProtocol} where id = ${host.id}`
  expect(await ensure(chat)).toMatchObject({ state: 'creating', hostId: host.id })
})

test('a placement that waited for another chat’s placement on the same host counts the runtime it placed, so a full host is never overcommitted', async () => {
  const host = await fakeHost('Contended host', { memoryGibibytes: 3 })
  const [placedChat, waitingChat] = [await newRuntimeChat(), await newRuntimeChat()]
  let waitingPlacement: ReturnType<typeof ensure> | undefined
  await database.$client.begin(async (placing) => {
    await placing`select 1 from runtime_hosts where workspace_id = ${acme} and id = ${host.id} for update`
    await placing`
      insert into runtimes (workspace_id, id, chat_id, host_id, state, host_online, image, last_active_at, created_at, state_changed_at)
      values (${acme}, ${crypto.randomUUID()}, ${placedChat}, ${host.id}, 'creating', true, ${testSpyriaAgentImage}, now(), now(), now())`
    waitingPlacement = ensure(waitingChat)
    await waitFor(() => waitingOnLock(database))
  })
  expect(await waitingPlacement).toMatchObject({ state: 'failed', failure: 'no_capacity', hostId: null })
  expect(host.commands.filter(({ op }) => op === 'create')).toEqual([])
})

test('ten concurrent ensureRuntimeRunning calls for one chat create one runtime and one create command', async () => {
  const host = await fakeHost('Busy host')
  const chat = await newRuntimeChat()
  await Promise.all(Array.from({ length: 10 }, () => ensure(chat)))
  const runtime = await runningRuntime(chat)
  expect(await database.$client`select id from runtimes where chat_id = ${chat}`).toHaveLength(1)
  expect(host.lifecycleCommands()).toEqual(['create', 'start'])
  expect(await jobsOf('runtime.create', runtime.id)).toHaveLength(1)
})

test('a runtime the key migration marked outdated is replaced on the next prompt with a derived key, and its old container is removed', async () => {
  const host = await fakeHost('Outdated runtime host')
  const chat = await newRuntimeChat()
  const old = await runningRuntime(chat)
  await database.$client`update runtimes set state = 'failed', failure = 'outdated' where id = ${old.id}`

  const placed = await ensure(chat)
  expect(placed.id).not.toBe(old.id)
  await runtimeIn(chat, 'running')
  await waitFor(() => !host.containers.has(old.id))
  expect(host.commands.find((command) => command.op === 'create' && command.runtimeId === placed.id)).toMatchObject({
    apiKey: gateway.sandboxProvider.apiKeyOf({ workspaceId: acme, runtimeId: placed.id }),
  })
})

test('a stopped runtime resumes with start only; a missing container is recreated with the same id and key', async () => {
  const host = await fakeHost('Resuming host')
  const chat = await newRuntimeChat()
  const runtime = await stoppedRuntime(chat)
  const apiKey = host.containers.get(runtime.id)?.apiKey
  expect(host.containers.get(runtime.id)?.running).toBe(false)
  host.commands.length = 0

  expect(await ensure(chat)).toMatchObject({ id: runtime.id, state: 'starting' })
  await runtimeIn(chat, 'running')
  expect(host.lifecycleCommands()).toEqual(['start'])

  await stoppedRuntime(chat)
  host.containers.delete(runtime.id)
  host.commands.length = 0
  await ensure(chat)
  await runtimeIn(chat, 'running')
  expect(host.lifecycleCommands()).toEqual(['create', 'start'])
  expect(host.commands.find((command) => command.op === 'create')).toMatchObject({ runtimeId: runtime.id, apiKey })
  expect(await runtimeOf(chat)).not.toHaveProperty('api_key')
})

test('a running runtime whose container its connected host reports missing is stopped at once, and the next prompt recreates it; another host cannot stop it', async () => {
  const hosts = [await fakeHost('Host losing a container'), await fakeHost('Other host')]
  const chat = await newRuntimeChat()
  const runtime = await runningRuntime(chat)
  const [host, otherHost] = runtime.host_id === hosts[0]?.id ? hosts : [...hosts].reverse()
  if (!host || !otherHost) throw new Error('Two hosts are needed')
  const relayedThrough = (hostId: string) =>
    gateway.sandboxProvider
      .connect({ workspaceId: acme, hostId: runtimeHostId(hostId), runtimeId: runtime.id })
      .fetch({ method: 'GET', path: '/ready' })

  await expect(relayedThrough(otherHost.id)).rejects.toThrow(new Error('refused: the runtime container is missing'))
  expect(await runtimeOf(chat)).toMatchObject({ state: 'running', host_id: host.id })

  host.containers.delete(runtime.id)
  await expect(relayedThrough(host.id)).rejects.toThrow(new Error('refused: the runtime container is missing'))
  expect(await runtimeOf(chat)).toMatchObject({ state: 'stopped', host_id: host.id })

  host.commands.length = 0
  await ensure(chat)
  await runtimeIn(chat, 'running')
  expect(host.lifecycleCommands()).toEqual(['create', 'start'])
  expect(host.containers.get(runtime.id)?.running).toBe(true)
})

test('a running runtime whose container exited is stopped as soon as a call or a browser start reaches it, and the next prompt starts its container again', async () => {
  const host = await fakeHost('Host with an exited container')
  const chat = await newRuntimeChat()
  const runtime = await runningRuntime(chat)
  const sandbox = gateway.sandboxProvider.connect({
    workspaceId: acme,
    hostId: runtimeHostId(host.id),
    runtimeId: runtime.id,
  })
  const exitContainer = () => Object.assign(host.containers.get(runtime.id) ?? {}, { running: false })

  exitContainer()
  await expect(sandbox.fetch({ method: 'GET', path: '/ready' })).rejects.toThrow(
    new Error('refused: the runtime is not running'),
  )
  expect(await runtimeOf(chat)).toMatchObject({ state: 'stopped', host_id: host.id })
  host.commands.length = 0
  await ensure(chat)
  await runtimeIn(chat, 'running')
  expect(host.lifecycleCommands()).toEqual(['start'])

  exitContainer()
  await expect(sandbox.startBrowser('member', {})).rejects.toThrow(new Error('refused: the runtime is not running'))
  expect(await runtimeOf(chat)).toMatchObject({ state: 'stopped', host_id: host.id })
})

test('a runtime whose host drops while it starts goes back to stopped on that host and starts there again once it returns, keeping its container and volumes', async () => {
  const host = await fakeHost('Dropping host')
  const chat = await newRuntimeChat()
  const runtime = await stoppedRuntime(chat)
  host.hold('start')
  host.commands.length = 0
  await ensure(chat)
  await waitFor(() => host.commands.some(({ op }) => op === 'start'))
  const capturedConsole = captureConsole()
  await host.disconnect()

  await waitFor(async () => (await jobsOf('runtime.start', runtime.id)).some((job) => job.state === 'done'), 15_000)
  capturedConsole.restore()
  expect(await runtimeOf(chat)).toMatchObject({ id: runtime.id, state: 'stopped', failure: null, host_id: host.id })
  expect(await jobsOf('runtime.discard', runtime.id)).toEqual([])
  expect(await ensure(chat)).toMatchObject({ id: runtime.id, state: 'stopped' })

  await host.connect()
  await ensure(chat)
  await runtimeIn(chat, 'running')
  expect((await runtimeOf(chat)).id).toBe(runtime.id)
  expect(host.commands.filter(({ runtimeId }) => runtimeId === runtime.id).map(({ op }) => op)).not.toContain('remove')
})

test('a stop or a removal that runs out of attempts while its host is disconnected stays pending and finishes once the host returns', async () => {
  const host = await fakeHost('Disconnected Docker host')
  const [stoppingChat, removingChat] = [await newRuntimeChat(), await newRuntimeChat()]
  const stopping = await runningRuntime(stoppingChat)
  const removing = await stoppedRuntime(removingChat)
  await host.disconnect()
  await database.$client`update runtime_hosts set status = 'online' where id = ${host.id}`
  await database.$client`update runtimes set host_online = true where host_id = ${host.id}`
  const capturedConsole = captureConsole()
  try {
    await zeroDatabase.transaction((tx) =>
      stopChatRuntime(
        { transactor: createRuntimeTransactor(tx) },
        { workspaceId: acme, chatId: stoppingChat, now: Date.now() },
      ),
    )
    expect(await archive(removingChat)).toEqual(succeeded)
    await waitFor(async () => (await jobsOf('runtime.stop', stopping.id)).some((job) => job.state === 'failed'), 15_000)
    await waitFor(
      async () => (await jobsOf('runtime.remove', removing.id)).some((job) => job.state === 'failed'),
      15_000,
    )
    expect((await runtimeOf(stoppingChat)).state).toBe('stopping')
    expect((await runtimeOf(removingChat)).state).toBe('removing')
  } finally {
    capturedConsole.restore()
    await host.connect()
  }
  await runtimeIn(stoppingChat, 'stopped')
  await runtimeIn(removingChat, 'removed')
  expect(host.containers.get(stopping.id)?.running).toBe(false)
  expect(host.containers.has(removing.id)).toBe(false)
})

test('a last stop attempt cut short by its host disconnecting does not record stopped a runtime that may still run, and the stop finishes once the host returns', async () => {
  const host = await fakeHost('Docker host disconnecting mid-stop')
  const chat = await newRuntimeChat()
  const stopping = await runningRuntime(chat)
  await database.$client`update runtimes set state = 'stopping' where id = ${stopping.id}`
  const releaseStop = host.hold('stop')
  const lastStopAttemptError = runtimeJobs['runtime.stop']({
    workspaceId: acme,
    payload: { runtimeId: stopping.id },
    isLastAttempt: true,
    transact: (work) => zeroDatabase.transaction(work),
  }).then(
    () => undefined,
    (error: unknown) => error,
  )
  await waitFor(() => host.commands.some(({ op, runtimeId }) => op === 'stop' && runtimeId === stopping.id))
  await host.disconnect()
  expect(await lastStopAttemptError).toBeInstanceOf(HostDisconnected)
  expect((await runtimeOf(chat)).state).toBe('stopping')
  await host.connect()
  await runtimeIn(chat, 'stopped')
  expect(host.containers.get(stopping.id)?.running).toBe(false)
  releaseStop()
})

test('after a server restart, a start that runs before the host reconnects leaves a runtime that already ran stopped, and it starts there once the host returns', async () => {
  const host = await fakeHost('Restarted server host')
  const chat = await newRuntimeChat()
  const runtime = await stoppedRuntime(chat)
  await host.disconnect()
  await database.$client`update runtime_hosts set status = 'online' where id = ${host.id}`
  await database.$client`update runtimes set host_online = true where host_id = ${host.id}`
  const capturedConsole = captureConsole()
  try {
    await ensure(chat)
    await waitFor(async () => (await jobsOf('runtime.start', runtime.id)).some((job) => job.state === 'done'), 15_000)
    expect(await runtimeOf(chat)).toMatchObject({ id: runtime.id, state: 'stopped', failure: null })
    expect(await jobsOf('runtime.discard', runtime.id)).toEqual([])
  } finally {
    capturedConsole.restore()
    await host.connect()
  }
  await ensure(chat)
  await runtimeIn(chat, 'running')
  expect((await runtimeOf(chat)).id).toBe(runtime.id)
})

test('the sweep stops runtimes idle for more than an hour only, and touchRuntime or an open agent turn postpones it', async () => {
  const host = await fakeHost('Sweeping host')
  const [idleChat, activeChat, touchedChat, turnChat] = [
    await newRuntimeChat(),
    await newRuntimeChat(),
    await newRuntimeChat(),
    await newRuntimeChat(),
  ]
  const idle = await runningRuntime(idleChat)
  await runningRuntime(activeChat)
  await runningRuntime(touchedChat)
  await runningRuntime(turnChat)
  await idleFor(idleChat, '61 minutes')
  await idleFor(activeChat, '59 minutes')
  await idleFor(touchedChat, '61 minutes')
  await idleFor(turnChat, '2 hours')
  await database.$client`update chats set agent_turn_message_id = ${crypto.randomUUID()} where id = ${turnChat}`
  await touch(touchedChat)
  const touchedAt = new Date((await runtimeOf(touchedChat)).last_active_at)
  expect(Date.now() - touchedAt.getTime()).toBeLessThan(5000)
  await touch(touchedChat)
  expect(new Date((await runtimeOf(touchedChat)).last_active_at)).toEqual(touchedAt)

  await sweep()
  await runtimeIn(idleChat, 'stopped')
  expect((await runtimeOf(activeChat)).state).toBe('running')
  expect((await runtimeOf(touchedChat)).state).toBe('running')
  expect((await runtimeOf(turnChat)).state).toBe('running')
  expect(host.commands.filter((command) => command.op === 'stop').map((command) => command.runtimeId)).toEqual([
    idle.id,
  ])
})

test('a stop or a removal that keeps failing while its host stays connected records the runtime stopped, or failed for a later retry, on its last attempt', async () => {
  const host = await fakeHost('Failing Docker host')
  const [stoppingChat, removingChat] = [await newRuntimeChat(), await newRuntimeChat()]
  const stopping = await runningRuntime(stoppingChat)
  await stoppedRuntime(removingChat)
  host.failing('stop')
  host.failing('remove')
  const capturedConsole = captureConsole()
  await idleFor(stoppingChat, '2 hours')
  await idleFor(removingChat, '8 days')
  await sweep()
  await runtimeIn(stoppingChat, 'stopped')
  await runtimeIn(removingChat, 'failed')
  await waitFor(async () => (await jobsOf('runtime.stop', stopping.id)).every(({ state }) => state !== 'running'))
  capturedConsole.restore()
  expect((await runtimeOf(removingChat)).failure).toBe('remove_failed')
  expect((await jobsOf('runtime.stop', stopping.id)).map(({ state, attempts }) => ({ state, attempts }))).toEqual([
    { state: 'done', attempts: maximumJobAttempts },
  ])
})

test('the sweep settles a runtime whose job was abandoned in a transient state past every attempt, so a retry can start it again', async () => {
  await fakeHost('Abandoned jobs host')
  const [startingChat, stoppingChat, recentChat] = [
    await newRuntimeChat(),
    await newRuntimeChat(),
    await newRuntimeChat(),
  ]
  for (const chat of [startingChat, stoppingChat, recentChat]) await runningRuntime(chat)
  const leaveIn = (chat: ChatId, state: string, interval: string) =>
    database.$client`
      update runtimes set state = ${state}, state_changed_at = now() - ${interval}::interval where chat_id = ${chat}`
  await leaveIn(startingChat, 'starting', '7 hours')
  await leaveIn(stoppingChat, 'stopping', '7 hours')
  await leaveIn(recentChat, 'starting', '1 hour')
  await sweep()
  expect(await runtimeOf(startingChat)).toMatchObject({ state: 'failed', failure: 'start_failed' })
  expect(await runtimeOf(stoppingChat)).toMatchObject({ state: 'stopped', failure: null })
  expect(await runtimeOf(recentChat)).toMatchObject({ state: 'starting' })
  await retry(startingChat)
  await runtimeIn(startingChat, 'running')
})

test('the sweep removes runtimes stopped for 7 days with their container and volumes, keeping the chat history', async () => {
  const host = await fakeHost('Removing host')
  const oldChat = await newRuntimeChat('Old chat')
  const promptId = `message-${crypto.randomUUID()}`
  await database.$client.begin(async (sql) => {
    await sql`
      insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, created_at)
      values (${acme}, ${oldChat}, ${promptId}, 1, 'member', ${alice}, 'Go', now())`
    await sql`
      insert into events (workspace_id, chat_id, id, seq, type, actor, payload, created_at)
      values (${acme}, ${oldChat}, ${promptId}, 1, 'message.posted', ${alice}, '{}', now())`
  })
  const recentChat = await newRuntimeChat()
  const old = await stoppedRuntime(oldChat)
  await stoppedRuntime(recentChat)
  const historyOf = async () => ({
    events: (await database.$client`select id from events where chat_id = ${oldChat}`).length,
    messages: (await database.$client`select id from messages where chat_id = ${oldChat}`).length,
  })
  const history = await historyOf()
  expect(history.messages).toBeGreaterThan(0)

  await idleFor(oldChat, '8 days')
  await idleFor(recentChat, '6 days')
  await sweep()
  await runtimeIn(oldChat, 'removed')
  expect((await runtimeOf(recentChat)).state).toBe('stopped')
  expect(host.containers.has(old.id)).toBe(false)
  expect(host.commands.filter((command) => command.op === 'remove').map((command) => command.runtimeId)).toEqual([
    old.id,
  ])
  expect(await historyOf()).toEqual(history)
})

test('the sweep marks hosts whose claim code expired unclaimed as expired, leaving live codes and paired hosts', async () => {
  const insertHost = async (status: string, claimExpiresIn: string) => {
    const id = `host-${crypto.randomUUID()}`
    await database.$client`
      insert into runtime_hosts (workspace_id, id, name, status, claim_expires_at, running_runtimes, created_by, created_at)
      values (${acme}, ${id}, 'Claim host', ${status}, now() + ${claimExpiresIn}::interval, 0, ${alice}, now())`
    return id
  }
  const statusOf = async (hostId: string) =>
    (await database.$client`select status from runtime_hosts where id = ${hostId}`)[0]?.status
  const [lapsed, live, paired] = [
    await insertHost('waiting', '-1 second'),
    await insertHost('waiting', '10 minutes'),
    await insertHost('offline', '-1 day'),
  ]

  await sweep()
  expect(await statusOf(lapsed)).toBe('expired')
  expect(await statusOf(live)).toBe('waiting')
  expect(await statusOf(paired)).toBe('offline')
})

test('archiving a runtime chat removes its runtime', async () => {
  const host = await fakeHost('Archiving host')
  const chat = await newRuntimeChat()
  const runtime = await runningRuntime(chat)
  expect(await archive(chat)).toEqual(succeeded)
  await runtimeIn(chat, 'removed')
  expect(host.containers.has(runtime.id)).toBe(false)
})

test('archiving a chat while its container is being created removes the container once the creation ends', async () => {
  const host = await fakeHost('Archived while creating host')
  const chat = await newRuntimeChat()
  const releaseCreate = host.hold('create')
  const runtime = await ensure(chat)
  await waitFor(() => host.commands.some(({ op, runtimeId }) => op === 'create' && runtimeId === runtime.id))
  expect(await archive(chat)).toEqual(succeeded)
  await runtimeIn(chat, 'removed')
  releaseCreate()
  await waitFor(async () => (await jobsOf('runtime.create', runtime.id)).every((job) => job.state === 'done'))
  await waitFor(
    () => host.commands.filter(({ op, runtimeId }) => op === 'remove' && runtimeId === runtime.id).length === 2,
  )
  expect(host.containers.has(runtime.id)).toBe(false)
  expect((await runtimeOf(chat)).state).toBe('removed')
})

test('a start or retry waiting on an archive in progress is refused once it commits and places no runtime', async () => {
  const host = await fakeHost('Archived chat host')
  const [startedChat, retriedChat] = [await newRuntimeChat(), await newRuntimeChat()]
  for (const [chat, placeDuringArchive] of [
    [startedChat, ensure],
    [retriedChat, retry],
  ] as const) {
    let placement: Promise<void> | undefined
    await database.$client.begin(async (archiving) => {
      await archiving`update chats set archived = true where workspace_id = ${acme} and id = ${chat}`
      placement = expect(placeDuringArchive(chat)).rejects.toMatchObject({ code: 'runtime_chat_archived' })
      await waitFor(() => waitingOnLock(database))
    })
    await placement
  }
  expect(
    (await database.$client`select id from runtimes where chat_id in (${startedChat}, ${retriedChat})`).map(
      ({ id }) => id,
    ),
  ).toEqual([])
  expect(host.commands.filter(({ op }) => op === 'create')).toEqual([])
})

test('commands to an offline host retry until it returns, rows stay untouched meanwhile, the idle sweep stops nothing there, and hello reconciles drift', async () => {
  const host = await fakeHost('Flaky host')
  const [stoppingChat, vanishedChat, revivedChat] = [
    await newRuntimeChat(),
    await newRuntimeChat(),
    await newRuntimeChat(),
  ]
  const stopping = await runningRuntime(stoppingChat)
  const vanished = await runningRuntime(vanishedChat)
  const revived = await stoppedRuntime(revivedChat)
  await host.disconnect()
  const before = [await runtimeOf(vanishedChat), await runtimeOf(revivedChat)]

  await idleFor(stoppingChat, '2 hours')
  await sweep()
  expect((await runtimeOf(stoppingChat)).state).toBe('running')
  expect(await jobsOf('runtime.stop', stopping.id)).toEqual([])
  await zeroDatabase.transaction((tx) =>
    stopChatRuntime(
      { transactor: createRuntimeTransactor(tx) },
      { workspaceId: acme, chatId: stoppingChat, now: Date.now() },
    ),
  )
  await waitFor(async () =>
    (await jobsOf('runtime.stop', stopping.id)).some((job) => job.last_error !== null && job.attempts >= 2),
  )
  expect((await runtimeOf(stoppingChat)).state).toBe('stopping')
  expect([await runtimeOf(vanishedChat), await runtimeOf(revivedChat)]).toEqual(before)

  host.containers.delete(vanished.id)
  const revivedContainer = host.containers.get(revived.id)
  if (revivedContainer) revivedContainer.running = true
  await host.connect()
  await runtimeIn(stoppingChat, 'stopped')
  await runtimeIn(vanishedChat, 'stopped')
  await runtimeIn(revivedChat, 'running')
  expect(host.containers.get(stopping.id)?.running).toBe(false)
  await waitFor(async () =>
    (await jobsOf('runtime.stop', stopping.id)).some((job) => job.state === 'done' && job.attempts >= 2),
  )
})

test('a host that connects removes the runtimes Spyria no longer knows or removed, and keeps the others', async () => {
  const host = await fakeHost('Leaking host')
  const [keptChat, removedChat] = [await newRuntimeChat(), await newRuntimeChat()]
  const kept = await stoppedRuntime(keptChat)
  const removed = await stoppedRuntime(removedChat)
  await host.disconnect()
  await database.$client`update runtimes set state = 'removed' where id = ${removed.id}`
  const discarded = crypto.randomUUID()
  host.containers.set(discarded, { running: false, apiKey: '' })
  host.commands.length = 0

  await host.connect()
  await waitFor(() => !host.containers.has(discarded) && !host.containers.has(removed.id))
  expect(host.containers.has(kept.id)).toBe(true)
  expect(
    host.commands
      .filter((command) => command.op === 'remove')
      .map((command) => command.runtimeId)
      .toSorted(),
  ).toEqual([discarded, removed.id].toSorted())
  expect((await runtimeOf(keptChat)).state).toBe('stopped')
})

test('removing a host marks its runtimes failed/lost', async () => {
  const host = await fakeHost('Doomed host')
  const [runningChat, stoppedChat] = [await newRuntimeChat(), await newRuntimeChat()]
  await runningRuntime(runningChat)
  await stoppedRuntime(stoppedChat)
  expect(
    await requestMutation(app, database, aliceInAcme, 'runtime.removeHost', {
      workspaceId: acme,
      hostId: host.id,
      deleteRuntimes: false,
    }),
  ).toEqual(succeeded)
  await host.closed()
  for (const chat of [runningChat, stoppedChat])
    expect(await runtimeOf(chat)).toMatchObject({ state: 'failed', failure: 'lost' })
  expect(await archive(runningChat)).toEqual(succeeded)
  expect((await runtimeOf(runningChat)).state).toBe('removed')
})

test('the API key never reaches Zero rows or logs, and other workspaces never see the runtime', async () => {
  const consoleCalls = captureConsole()
  try {
    const host = await fakeHost('Secret host')
    const chat = await newRuntimeChat('Runtime chat', bob)
    const runtime = await runningRuntime(chat)
    const apiKey = host.containers.get(runtime.id)?.apiKey ?? ''
    expect(apiKey).not.toBe('')
    const bobsAcme = await openZeroStore(createZeroStore, bob, [acme])
    await waitFor(() => bobsAcme.read().runtimes.some((row) => row.chatId === chat && row.state === 'running'))
    const alicesGlobex = await openZeroStore(createZeroStore, alice, [globex])
    expect(alicesGlobex.read().runtimes).toEqual([])
    const replicated = JSON.stringify(bobsAcme.read().runtimes)
    for (const secret of [apiKey, 'apiKey']) expect(replicated).not.toContain(secret)

    await stoppedRuntime(chat)
    await ensure(chat)
    await runtimeIn(chat, 'running')
    expect(await archive(chat)).toEqual(succeeded)
    await runtimeIn(chat, 'removed')
    expect(consoleCalls.logged()).not.toContain(apiKey)
  } finally {
    consoleCalls.restore()
  }
})

const promptly = <Result>(work: Promise<Result>) =>
  Promise.race([
    work,
    Bun.sleep(1000).then(() => {
      throw new Error('No answer within 1 s')
    }),
  ])
const transactionsHeldIdleFor = async (milliseconds: number) => {
  await Bun.sleep(milliseconds)
  return database.$client`
    select pid, query from pg_stat_activity
    where datname = current_database() and application_name = current_setting('application_name')
      and state like 'idle in transaction%' and state_change < now() - make_interval(secs => ${milliseconds / 1000})`
}
const sweepsDone = async () =>
  (await database.$client`select id from jobs where type = 'sessions.sweep' and state = 'done'`).length

test('a slow start holds no transaction: ensureRuntimeRunning answers and other jobs complete meanwhile', async () => {
  const host = await fakeHost('Slow host')
  const [slowChat, otherChat] = [await newRuntimeChat(), await newRuntimeChat()]
  const releaseStart = host.hold('start')
  try {
    const slow = await ensure(slowChat)
    await waitFor(() => host.commands.some((command) => command.op === 'start' && command.runtimeId === slow.id))
    expect([...(await transactionsHeldIdleFor(500))]).toEqual([])
    expect(await promptly(ensure(slowChat))).toMatchObject({ id: slow.id, state: 'creating' })

    const sweepsBefore = await sweepsDone()
    await database.$client`
      insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
      values (${acme}, ${crypto.randomUUID()}, 'sessions.sweep', '{}'::jsonb, now(), 0, 'queued')`
    await waitFor(async () => (await sweepsDone()) === sweepsBefore + 1, 3000)
    await promptly(runningRuntime(otherChat))
    expect((await runtimeOf(slowChat)).state).toBe('creating')
  } finally {
    releaseStart()
  }
  await runtimeIn(slowChat, 'running')
})

test('a runtime job whose worker died after claiming it is claimed again once its lease expires, and converges', async () => {
  const host = await fakeHost('Crashed worker host')
  const chat = await newRuntimeChat()
  const id = crypto.randomUUID()
  const apiKey = gateway.sandboxProvider.apiKeyOf({ workspaceId: acme, runtimeId: id })
  await database.$client.begin(async (sql) => {
    await sql`
      insert into runtimes (workspace_id, id, chat_id, host_id, state, image, api_key_id, last_active_at, created_at,
        state_changed_at)
      values (${acme}, ${id}, ${chat}, ${host.id}, 'creating', ${testSpyriaAgentImage},
        ${gateway.sandboxProvider.currentApiKeyId}, now(), now(), now())`
    await sql`
      insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
      values (${acme}, ${`job-${id}`}, 'runtime.create', ${JSON.stringify({ runtimeId: id })}::jsonb, now() + interval '1 second', 0, 'running')`
  })
  host.containers.set(id, { running: false, apiKey })

  await runtimeIn(chat, 'running')
  expect(host.lifecycleCommands()).toEqual(['start'])
  await waitFor(async () => (await jobsOf('runtime.create', id))[0]?.state === 'done')
  expect(await jobsOf('runtime.create', id)).toMatchObject([{ state: 'done', attempts: 2 }])
})

test('a machine session installs its harness once while the runtime reads installing; a restart and a second session install nothing, and a workspace runtime never asks', async () => {
  const workspaceHost = await fakeHost('Workspace host')
  await runningRuntime(await newRuntimeChat())
  const machine = await newMachine()
  const chat = await newRuntimeChat('Machine chat', undefined, defaultHarness)
  const release = machine.hold('install')
  await ensure(chat)
  await runtimeIn(chat, 'installing')
  release()
  await runtimeIn(chat, 'running')
  expect(harnessCommands(machine)).toEqual(['create', 'installed', 'install', 'start'])
  expect(machine.commands.find(({ op }) => op === 'install')).toMatchObject({ harness: defaultHarness })

  machine.commands.length = 0
  await stoppedRuntime(chat)
  await ensure(chat)
  await runtimeIn(chat, 'running')
  await runningRuntime(await newRuntimeChat('Second machine chat', undefined, defaultHarness))
  expect(harnessCommands(machine)).toEqual(['installed', 'start', 'create', 'installed', 'start'])
  expect(workspaceHost.commands.map(({ op }) => op)).not.toContain('installed')
  expect(workspaceHost.commands.map(({ op }) => op)).not.toContain('install')
})

test('a sign-in expiring while its machine is removed waits for the removal and leaves the machine removed', async () => {
  const machine = await newMachine()
  const chat = await newRuntimeChat('Machine chat', undefined, defaultHarness)
  await runningRuntime(chat)
  let expiring: Promise<void> | undefined
  await database.$client.begin(async (removing) => {
    await removing`update runtime_hosts set removed_at = now() where id = ${machine.id}`
    expiring = zeroDatabase.transaction((tx) =>
      expireSignIn(
        { transactor: createRuntimeTransactor(tx) },
        { workspaceId: acme, chatId: chat, tool: defaultHarness },
      ),
    )
    await waitFor(() => waitingOnLock(database))
  })
  await expiring
  const [host] = await database.$client`select removed_at, capacity from runtime_hosts where id = ${machine.id}`
  expect(host?.removed_at).not.toBeNull()
  expect(host?.capacity.expiredSignIns).toEqual({})
})

test('a machine that disconnects while it installs the harness leaves the runtime waiting for the machine, not failed with a made-up install reason, and it runs once the machine is back', async () => {
  const machine = await newMachine()
  const chat = await newRuntimeChat('Machine chat', undefined, defaultHarness)
  const releaseInstall = machine.hold('install')
  await ensure(chat)
  await runtimeIn(chat, 'installing')
  const { id } = await runtimeOf(chat)
  const capturedConsole = captureConsole()
  await machine.disconnect()
  releaseInstall()

  await waitFor(async () => (await jobsOf('runtime.create', id)).some((job) => job.state === 'done'), 15_000)
  capturedConsole.restore()
  expect(await runtimeOf(chat)).toMatchObject({ id, state: 'failed', failure: 'no_host' })

  await machine.connect()
  await ensure(chat)
  await runtimeIn(chat, 'running')
})

test("a failed install fails the runtime at once with npm's reason and stops its container to release its network; a retry removes it from its host, installs and runs, and failed runtimes idle for 7 days are removed by the sweep", async () => {
  const machine = await newMachine()
  const [retriedChat, abandonedChat] = [
    await newRuntimeChat('Retried chat', undefined, 'codex'),
    await newRuntimeChat('Abandoned chat', undefined, 'codex'),
  ]
  const reason =
    "code E404\n404 Not Found - GET http://registry.invalid/@openai%2fcodex - '@openai/codex@0.162.1' is not in this registry."
  machine.failInstall(reason)
  const capturedConsole = captureConsole()
  for (const chat of [retriedChat, abandonedChat]) {
    await ensure(chat)
    await runtimeIn(chat, 'failed')
  }
  capturedConsole.restore()
  const [failed, abandoned] = [await runtimeOf(retriedChat), await runtimeOf(abandonedChat)]
  expect(failed.failure).toBe(`install_failed: ${reason}`)
  const commandsOf = (runtimeId: string) => machine.commands.filter((command) => command.runtimeId === runtimeId)
  const opsOf = (runtimeId: string) => commandsOf(runtimeId).map(({ op }) => op)
  expect(harnessCommands({ commands: commandsOf(failed.id) })).toEqual(['create', 'installed', 'install'])
  await waitFor(() => opsOf(failed.id).includes('stop') && opsOf(abandoned.id).includes('stop'))
  expect(machine.containers.get(failed.id)?.running).toBe(false)

  machine.failInstall(undefined)
  await retry(retriedChat)
  await runtimeIn(retriedChat, 'running')
  await waitFor(() => !machine.containers.has(failed.id))
  expect(opsOf(failed.id).at(-1)).toBe('remove')
  const retried = await runtimeOf(retriedChat)
  expect(retried.id).not.toBe(failed.id)
  expect(retried.failure).toBeNull()
  expect(machine.installedHarnesses).toEqual(new Set(['codex']))

  await idleFor(abandonedChat, '6 days')
  await sweep()
  expect((await runtimeOf(abandonedChat)).state).toBe('failed')
  await idleFor(abandonedChat, '8 days')
  await sweep()
  await runtimeIn(abandonedChat, 'removed')
  expect(machine.containers.has(abandoned.id)).toBe(false)
  expect(opsOf(abandoned.id).at(-1)).toBe('remove')
})

const chatOn = async (repository: string | null, ownerId = alice) => {
  const chat = await newRuntimeChat()
  await database.$client`update chats set repository = ${repository}, owner_user_id = ${ownerId} where id = ${chat}`
  return chat
}
const packageCacheKeyOf = async (host: FakeHost, chat: ChatId) => {
  const { id } = await runningRuntime(chat)
  return host.commands.find((command) => command.op === 'create' && command.runtimeId === id)?.packageCacheKey
}

test('a runtime on a repository mounts a package cache its owner’s runtimes on that repository share; another owner, another repository or a chat without a repository get none of it', async () => {
  const host = await fakeHost('Cache host', { memoryGibibytes: 32 })
  const first = await packageCacheKeyOf(host, await chatOn('acme/app'))
  expect(first).toMatch(/^[a-f0-9]{32}$/)
  expect(await packageCacheKeyOf(host, await chatOn('acme/app'))).toBe(first)
  const others = [
    await packageCacheKeyOf(host, await chatOn('acme/app', bob)),
    await packageCacheKeyOf(host, await chatOn('acme/site')),
  ]
  expect(new Set([first, ...others]).size).toBe(3)
  expect(await packageCacheKeyOf(host, await chatOn(null))).toBeUndefined()
})

test('a Claude Code or Codex session is never placed on a workspace host: with only a workspace host online it fails with no_host', async () => {
  await database.$client`update runtime_hosts set removed_at = now() where owner_id = ${alice} and removed_at is null`
  const workspaceHost = await fakeHost('Workspace host')
  for (const harness of ['claude-code', 'codex']) {
    const failed = await ensure(await newRuntimeChat('Machine chat', undefined, harness))
    expect(failed).toMatchObject({ state: 'failed', failure: 'no_host', hostId: null })
  }
  expect(harnessCommands(workspaceHost)).toEqual([])
})

test('a runtime whose spyria-agent answers ready with a protocol below the minimum fails as outdated; an accepted one records its agent version', async () => {
  const host = await fakeHost('Old agent host', { agentProtocolVersion: 0 })
  const chat = await newRuntimeChat()
  const outdated = await ensure(chat)
  await runtimeIn(chat, 'failed')
  expect(await runtimeOf(chat)).toMatchObject({ id: outdated.id, failure: 'outdated', agent_protocol_version: null })
  await waitFor(() => host.containers.get(outdated.id)?.running === false)
  await host.disconnect()

  const current = await fakeHost('Current agent host')
  const freshChat = await newRuntimeChat()
  const running = await runningRuntime(freshChat)
  expect(await runtimeOf(freshChat)).toMatchObject({ id: running.id, agent_version: 'test', agent_protocol_version: 3 })
  expect(current.containers.get(running.id)?.running).toBe(true)
})

test('a stopped runtime left on an older image is recreated on the current image, with the same id, when it starts again', async () => {
  const host = await fakeHost('Upgraded host')
  const chat = await newRuntimeChat()
  const runtime = await stoppedRuntime(chat)
  const olderImage = `sha256:${'1'.repeat(64)}`
  await database.$client`update runtimes set image = ${olderImage} where id = ${runtime.id}`
  host.commands.length = 0

  expect(await ensure(chat)).toMatchObject({ id: runtime.id, state: 'starting' })
  await runtimeIn(chat, 'running')
  expect(host.lifecycleCommands()).toEqual(['recreate', 'start'])
  expect(host.commands.find((command) => command.op === 'recreate')).toMatchObject({
    runtimeId: runtime.id,
    image: testSpyriaAgentImage,
  })
  expect((await runtimeOf(chat)).image).toBe(testSpyriaAgentImage)
})

test('a runtime started before the secrets key rotated keeps its key while it runs, and is recreated under the current key when it starts again', async () => {
  const host = await fakeHost('Rotated key host')
  const chat = await newRuntimeChat()
  const runtime = await runningRuntime(chat)
  expect(runtime.api_key_id).toBe(gateway.sandboxProvider.currentApiKeyId)
  const gatewayBeforeRotation = createRuntimeHostGateway({ secretsKeyring: testSecretsKeyring, databases: () => [] })
  const keyBeforeRotation = gatewayBeforeRotation.sandboxProvider.apiKeyOf({ workspaceId: acme, runtimeId: runtime.id })
  await database.$client`update runtimes set api_key_id = ${testSecretsKeyring.currentKeyId} where id = ${runtime.id}`
  const container = host.containers.get(runtime.id)
  if (container) container.apiKey = keyBeforeRotation

  const recordedKeyId = (await runtimeOf(chat)).api_key_id
  expect(gateway.sandboxProvider.apiKeyOf({ workspaceId: acme, runtimeId: runtime.id, apiKeyId: recordedKeyId })).toBe(
    keyBeforeRotation,
  )
  host.commands.length = 0
  await ensure(chat)
  expect(host.lifecycleCommands()).toEqual([])

  await stoppedRuntime(chat)
  host.commands.length = 0
  expect(await ensure(chat)).toMatchObject({ id: runtime.id, state: 'starting' })
  await runtimeIn(chat, 'running')
  expect(host.lifecycleCommands()).toEqual(['recreate', 'start'])
  const currentKey = gateway.sandboxProvider.apiKeyOf({ workspaceId: acme, runtimeId: runtime.id })
  expect(currentKey).not.toBe(keyBeforeRotation)
  expect(host.commands.find((command) => command.op === 'recreate')).toMatchObject({
    runtimeId: runtime.id,
    apiKey: currentKey,
  })
  expect((await runtimeOf(chat)).api_key_id).toBe(gateway.sandboxProvider.currentApiKeyId)
})

test('suspending a workspace stops a runtime that is still starting once it is up, keeping its files, and still runs its held start to stop it', async () => {
  const host = await fakeHost('Suspended workspace host')
  const [startingChat, runningChat] = [await newRuntimeChat(), await newRuntimeChat()]
  await runningRuntime(runningChat)
  const starting = await stoppedRuntime(startingChat)
  await database.$client`update runtimes set state = 'starting' where chat_id = ${startingChat}`
  const heldStartId = crypto.randomUUID()
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
    values (${acme}, ${heldStartId}, 'runtime.start', ${JSON.stringify({ runtimeId: starting.id })}::jsonb,
      now() + interval '1 hour', 0, 'queued')`
  const stopsOf = () => host.commands.filter(({ op }) => op === 'stop').length
  try {
    expect(await suspendWorkspaceByOperator(database, { workspaceId: acme, confirmedName: 'Acme' })).toEqual({
      status: 'suspended',
    })
    await runtimeIn(startingChat, 'stopped')
    await runtimeIn(runningChat, 'stopped')
    const stopsBefore = stopsOf()
    await database.$client`update jobs set run_at = now() where workspace_id = ${acme} and id = ${heldStartId}`
    await waitFor(
      async () =>
        (await database.$client`select 1 from jobs where id = ${heldStartId} and state = 'queued'`).length === 0,
    )
    await waitFor(() => stopsOf() > stopsBefore)
    expect((await runtimeOf(startingChat)).state).toBe('stopped')
    expect(host.commands.filter(({ op }) => op === 'remove')).toEqual([])
  } finally {
    await resumeWorkspaceByOperator(database, { workspaceId: acme, confirmedName: 'Acme' })
  }
})
