import { afterAll, afterEach, expect, spyOn } from 'bun:test'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Billing } from '@spyria/billing/server'
import { conversationMutators } from '@spyria/conversation/server'
import { acme, alice, bob, lee } from '@spyria/db'
import { type Database, events, jobs, resetDatabase } from '@spyria/db/postgres'
import { setModelDirectory } from '@spyria/db/server-writes'
import {
  catalogueTestSignInServers,
  createTestDatabase,
  prepareSeededGatewayKeys,
  shareTestCrm,
  startTestGateway,
  startZeroCache,
  testGatewayAdmin,
  testSignInServers,
} from '@spyria/db/testing'
import {
  adminRoleId,
  builtInChatRoles,
  builtInWorkspaceRoles,
  type ChatId,
  type ChatPermission,
  chatId,
  type LogEvent,
  type LogSeverity,
  type MemberId,
  memberId,
  setLogOutput,
  type WorkspaceId,
  workspaceId,
} from '@spyria/kernel'
import { createLlmGateway } from '@spyria/profile/server'
import { runtimeMutators } from '@spyria/runtime/server'
import { workspaceMutators } from '@spyria/workspace/server'
import { Hono } from 'hono'
import { createAgentBridge } from '../agent-bridge/bridge.ts'
import { createApp, sessionClassifierOf } from '../app.ts'
import { type SecretsKeyring, secretsKeyringOf } from '../auth/secret-box.ts'
import { issueSessionToken } from '../auth/session-tokens.ts'
import { openSessions } from '../auth/sessions.ts'
import { createGitHubCheckouts, type GitHubDependencies } from '../github/github.ts'
import { startJobWorker } from '../job-worker.ts'
import { createModelCallRelay } from '../llm-relay.ts'
import { createRateLimiter, type RateBudgets, rateBudgets } from '../rate-limits.ts'
import { createRuntimeHostGateway, serverWebSocket } from '../runtime-hosts/gateway.ts'
import { createFakeLlm, type FakeLlmScript, fakeAgentLlm } from './fake-llm.ts'
import { createFakeMcp, fetchFromHost, sharedToolServer } from './fake-mcp.ts'
import {
  type ContainerAgent,
  createSpyriaAgentRelay,
  type FakeContainer,
  type HostFrame,
  type Launch,
  type ModelCall,
} from './spyria-agent-relay.ts'

export const testSecretsKey = 'e2e-and-integration-test-secrets-key'
export const testSecretsKeyring = secretsKeyringOf(testSecretsKey)
export const testSetupToken = 'e2e-and-integration-test-setup-token'
const unlimitedRateBudgets = Object.fromEntries(
  Object.entries(rateBudgets).map(([name, budget]) => [name, { ...budget, count: 1_000_000_000 }]),
) as RateBudgets
export const testAuthSettings = {
  rateLimits: unlimitedRateBudgets,
  tokenSecret: 'integration-test-secret',
  setupToken: testSetupToken,
  appOrigin: 'http://localhost:5190',
  oidc: { issuer: 'http://localhost:5557/dex', clientId: 'spyria', redirectUri: 'http://localhost:3100/auth/callback' },
}

export { acme, alice, bob, globex, lee } from '@spyria/db'
export const aliceInAcme = { workspaceId: acme, userId: alice }
export const bobInAcme = { workspaceId: acme, userId: bob }
export const leeInAcme = { workspaceId: acme, userId: lee }
export const succeeded = {}
export const failedWith = (message: string) => expect.objectContaining({ error: 'app', message })

export const inviteToAcme = (
  app: Parameters<typeof requestMutation>[0],
  database: Database,
  email: string,
  role = 'member',
) =>
  requestMutation(app, database, aliceInAcme, 'workspace.inviteMember', {
    workspaceId: acme,
    id: crypto.randomUUID(),
    email,
    role,
  })

export const removeFromAcme = (app: Parameters<typeof requestMutation>[0], database: Database, memberId: string) =>
  requestMutation(app, database, aliceInAcme, 'workspace.removeMember', { workspaceId: acme, memberId })

export const addWorkspaceWithAdmin = async (database: Database, workspaceId: string, name: string, adminId: string) => {
  const sql = database.$client
  await sql`
    insert into workspaces (workspace_id, name, created_by, created_at) values (${workspaceId}, ${name}, ${adminId}, now())`
  for (const role of builtInWorkspaceRoles) {
    await sql`
      insert into workspace_roles (workspace_id, id, name, built_in) values (${workspaceId}, ${role.id}, ${role.name}, true)`
    for (const permission of role.permissions)
      await sql`
        insert into workspace_role_permissions (workspace_id, role_id, permission)
        values (${workspaceId}, ${role.id}, ${permission})`
  }
  for (const role of builtInChatRoles)
    await sql`
      insert into chat_roles (workspace_id, id, name, permissions, built_in)
      values (${workspaceId}, ${role.id}, ${role.name}, ${sql.array([...role.permissions])}, true)`
  await sql`
    insert into memberships (workspace_id, user_id, role, display_name)
    values (${workspaceId}, ${adminId}, ${adminRoleId}, 'Admin')`
}

export const workspaceEventsOf = async (database: Database, workspaceId: string = acme) => [
  ...(await database.$client<{ type: string; actorId: string; payload: Record<string, unknown> }[]>`
    select type, actor_id as "actorId", payload from workspace_events where workspace_id = ${workspaceId}
    order by created_at`),
]

export const issueTestSession = async (
  database: Database,
  workspaceId: string,
  userId: string,
  databaseName?: string,
  lifetimeSeconds?: number,
) => {
  const [session] = [
    ...(await openSessions(database, userId, workspaceId)),
    ...(await openSessions(database, userId, workspaceId, workspaceId)),
  ]
  if (!session) throw new Error(`${userId} is not a member of ${workspaceId}`)
  const issued = await issueSessionToken(testAuthSettings.tokenSecret, session, { databaseName, lifetimeSeconds })
  return { ...issued, sessionId: session.sessionId }
}

export const sessionTokenOf = async (database: Database, workspaceId: string, userId: string) =>
  (await issueTestSession(database, workspaceId, userId)).token

export const waitFor = async (isDone: () => boolean | Promise<boolean>, timeoutMilliseconds = 10_000) => {
  const timedOutWhereAwaited = new Error(`The condition was not met within ${timeoutMilliseconds / 1000} s`)
  for (const deadline = Date.now() + timeoutMilliseconds; !(await isDone()); await sleep(10))
    if (Date.now() > deadline) throw timedOutWhereAwaited
}

export const createHolds = () => {
  const holdByName = new Map<string, { reached: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> }>()
  const holdOf = (name: string) => {
    const hold = holdByName.get(name) ?? { reached: Promise.withResolvers(), released: Promise.withResolvers() }
    holdByName.set(name, hold)
    return hold
  }
  return {
    wait: (name: string) => {
      const hold = holdOf(name)
      hold.reached.resolve()
      return hold.released.promise
    },
    reached: (name: string) => holdOf(name).reached.promise,
    release: async (name: string) => {
      const hold = holdOf(name)
      await hold.reached.promise
      hold.released.resolve()
    },
    releaseAll: (prefix = '') => {
      for (const [name, hold] of holdByName)
        if (name.startsWith(prefix)) {
          hold.released.resolve()
          holdByName.delete(name)
        }
    },
  }
}

const sharedAppId = 'spyriatest'
const zeroConnectMilliseconds = 30_000

type RequestingApp = { request: (path: string, init: RequestInit) => Response | Promise<Response> }

export const requestMutation = async (
  app: RequestingApp,
  database: Database,
  { workspaceId, userId }: { workspaceId: string; userId: string },
  name: string,
  args: Record<string, unknown>,
) => requestMutationWith(app, await sessionTokenOf(database, workspaceId, userId), name, args)

export const requestMutationWith = async (
  app: RequestingApp,
  token: string,
  name: string,
  args: Record<string, unknown>,
) => {
  const response = await app.request(`/api/mutate?schema=${sharedAppId}_0&appID=${sharedAppId}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({
      clientGroupID: crypto.randomUUID(),
      mutations: [{ type: 'custom', id: 1, clientID: crypto.randomUUID(), name, args: [args], timestamp: Date.now() }],
      pushVersion: 1,
      timestamp: Date.now(),
      requestID: crypto.randomUUID(),
    }),
  })
  return ((await response.json()) as { mutations: { result: unknown }[] }).mutations[0]?.result
}

export const queryWith = (app: RequestingApp, token: string) =>
  app.request('/api/query', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(['transform', [{ id: 'chats', name: 'chats', args: [] }]]),
  })

const integrationGatewayPort = 4880
const integrationAppPort = 4882
const integrationFakeMcpPort = 4883
export const integrationOAuthBase = `http://localhost:${integrationAppPort}/gateway-oauth`
export const sharedMcpUrl = `http://host.docker.internal:${integrationFakeMcpPort}/shared/mcp`
export const memberMcpUrl = `http://host.docker.internal:${integrationFakeMcpPort}/mcp`
export const unregisteredMcpUrl = `http://host.docker.internal:${integrationFakeMcpPort}/unregistered/mcp`
export const llmGatewayAt = (url: string) =>
  createLlmGateway({
    url,
    adminUser: testGatewayAdmin.user,
    adminPassword: testGatewayAdmin.password,
    toolServerFetch: fetchFromHost,
    oauthBase: integrationOAuthBase,
  })

const startSharedTestApp = async () => {
  const testDatabase = await createTestDatabase()
  const { database } = testDatabase
  const fakeLlmCalls: Record<string, string>[] = []
  const fakeLlmBodies: string[] = []
  let fakeLlmScript: FakeLlmScript | undefined
  const holds = createHolds()
  const holdServer = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      await holds.wait(new URL(request.url).searchParams.get('name') ?? '')
      return new Response(null, { status: 204 })
    },
  })
  const fakeLlm = new Hono()
    .use(async (context, next) => {
      fakeLlmCalls.push(Object.fromEntries(context.req.raw.headers))
      fakeLlmBodies.push(context.req.method === 'POST' ? await context.req.raw.clone().text() : '')
      await next()
    })
    .route(
      '/',
      createFakeLlm(() => fakeLlmScript && { ...fakeLlmScript, held: holds.wait }, { wordDelayMilliseconds: 0 }),
    )
  const llmGateway = llmGatewayAt(`http://127.0.0.1:${integrationGatewayPort}`)
  setModelDirectory(llmGateway.listedModels)
  const rateLimiter = createRateLimiter(testAuthSettings.rateLimits)
  const runtimeHosts = createRuntimeHostGateway({
    secretsKeyring: testSecretsKeyring,
    databases: () => [database],
    relayModelCall: createModelCallRelay({ llmGateway, agentBridge: () => agentBridge, limit: rateLimiter }),
  })
  const agentBridge = createAgentBridge({ sandboxProvider: runtimeHosts.sandboxProvider, llm: fakeAgentLlm })
  const app = createApp({ database, ...testAuthSettings, rateLimiter, llmGateway, runtimeHosts, agentBridge }).route(
    '/fake-llm',
    fakeLlm,
  )
  const server = Bun.serve({ port: integrationAppPort, fetch: app.fetch, websocket: serverWebSocket })
  const fakeMcp = createFakeMcp()
  const fakeMcpServer = Bun.serve({ port: integrationFakeMcpPort, fetch: fakeMcp.fetch })
  const stopServerAndDatabase = async () => {
    void server.stop(true)
    void fakeMcpServer.stop(true)
    void holdServer.stop(true)
    await testDatabase.drop()
  }
  const [zeroCache, gateway] = await Promise.allSettled([
    startZeroCache({ databaseName: testDatabase.name, port: 4890, appId: sharedAppId, serverUrl: server.url.origin }),
    startTestGateway({
      name: 'integration',
      port: integrationGatewayPort,
      fakeLlmUrl: `http://host.docker.internal:${server.port}/fake-llm`,
      oauthBase: integrationOAuthBase,
    }),
  ])
  if (zeroCache.status === 'rejected' || gateway.status === 'rejected') {
    if (zeroCache.status === 'fulfilled') await zeroCache.value.stop()
    await stopServerAndDatabase()
    throw zeroCache.status === 'rejected' ? zeroCache.reason : (gateway as PromiseRejectedResult).reason
  }
  await setUpTestToolServers(llmGateway, `http://host.docker.internal:${fakeMcpServer.port}`)
  const resultOf = (member: { workspaceId: string; userId: string }, name: string, args: Record<string, unknown>) =>
    requestMutation(app, database, member, name, args)
  const eventsOf = async (chatId: string) =>
    (await database.select().from(events))
      .filter((event) => event.chatId === chatId)
      .toSorted((first, second) => first.seq - second.seq)
  const changesOf = async (chatId: string) =>
    (await eventsOf(chatId)).map(({ seq, type, actor, payload }) => ({ seq, type, actor, payload }))
  return {
    database,
    app,
    port: Number(server.port),
    zeroCacheUrl: zeroCache.value.url,
    zeroCacheExited: zeroCache.value.exited,
    gateway: gateway.value,
    llmGateway,
    fakeMcp,
    seededGatewayKeys: () => prepareSeededGatewayKeys(gateway.value),
    fakeLlmCalls,
    fakeLlmBodies,
    holds,
    holdUrl: `http://localhost:${holdServer.port}/hold?`,
    setFakeLlmScript: (script: FakeLlmScript | undefined) => {
      fakeLlmScript = script
    },
    resultOf,
    eventsOf,
    changesOf,
    chatRow: (id: string) => database.query.chats.findFirst({ where: { id } }),
    messagesOf: (chatId: string) => database.query.messages.findMany({ where: { chatId }, orderBy: { seq: 'asc' } }),
    stop: async () => {
      await zeroCache.value.stop()
      await stopServerAndDatabase()
    },
  }
}

let sharedTestApp: ReturnType<typeof startSharedTestApp> | undefined
const openedZeroStores: { close: () => Promise<unknown> }[] = []
const closeZeroStores = () => Promise.all(openedZeroStores.splice(0).map((store) => store.close()))

export const openSharedTestApp = async () => {
  sharedTestApp ??= startSharedTestApp()
  const testApp = await sharedTestApp
  await closeZeroStores()
  testApp.holds.releaseAll()
  const writeSeededGatewayKeys = await testApp.seededGatewayKeys()
  await resetDatabase(testApp.database, async (transaction) => {
    await writeSeededGatewayKeys(transaction)
    await shareTestCrm(transaction)
    await catalogueTestSignInServers(transaction)
  })
  if (testApp.llmGateway.listedModels().length === 0) await testApp.llmGateway.refreshListedModels()
  return testApp
}

export const stopSharedTestApp = async () => {
  await closeZeroStores()
  await (await sharedTestApp)?.stop()
}

const openedTestApp = () => sharedTestApp ?? Promise.reject(new Error('Open the shared test app first'))

export const zeroSessionsOf = async (viewerId: string, workspaceIds: readonly string[]) =>
  Promise.all(
    (await openSessions((await openedTestApp()).database, viewerId))
      .filter((session) => workspaceIds.includes(session.workspaceId))
      .map(async (session) => {
        const issued = await issueSessionToken(testAuthSettings.tokenSecret, session)
        return { ...issued, workspaceId: workspaceId(issued.workspaceId) }
      }),
  )

const zeroStoreMutators = { ...workspaceMutators, ...conversationMutators, ...runtimeMutators }
export const openZeroStore = async <Store extends { whenLoaded: (workspace: WorkspaceId) => Promise<unknown> }>(
  createStore: (options: {
    memberId: MemberId
    sessions: Awaited<ReturnType<typeof zeroSessionsOf>>
    renew: (workspace: WorkspaceId) => Promise<Awaited<ReturnType<typeof zeroSessionsOf>>[number] | undefined>
    cacheURL: string
    billing: 'off'
    kvStore: 'mem'
    storageKeyPrefix: string
    mutators: typeof zeroStoreMutators
  }) => Store & { close: () => Promise<unknown> },
  viewerId: string,
  workspaceIds: readonly string[],
) => {
  const store = createStore({
    memberId: memberId(viewerId),
    sessions: await zeroSessionsOf(viewerId, workspaceIds),
    renew: async (workspace) => (await zeroSessionsOf(viewerId, [workspace]))[0],
    cacheURL: (await openedTestApp()).zeroCacheUrl,
    billing: 'off',
    kvStore: 'mem',
    storageKeyPrefix: `${crypto.randomUUID()}:`,
    mutators: zeroStoreMutators,
  })
  openedZeroStores.push(store)
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => timeout.reject(new Error(`The Zero client did not connect within ${zeroConnectMilliseconds / 1000} s`)),
    zeroConnectMilliseconds,
  )
  await Promise.race([
    Promise.all(workspaceIds.map((workspace) => store.whenLoaded(workspaceId(workspace)))),
    (await openedTestApp()).zeroCacheExited.then((reason) => Promise.reject(new Error(reason))),
    timeout.promise,
  ]).finally(() => clearTimeout(timer))
  return store
}

export const captureConsole = () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => spyOn(console, method))
  return {
    logged: () => spies.map((spy) => Bun.inspect(spy.mock.calls)).join('\n'),
    restore: () => {
      for (const spy of spies) spy.mockRestore()
    },
  }
}

export const captureLogs = () => {
  const events: (LogEvent & { severity: LogSeverity })[] = []
  setLogOutput((severity, logEvent) => events.push({ severity, ...logEvent }))
  return { events, restore: () => setLogOutput(undefined) }
}

export const everyStoredText = async (database: Database) => {
  const tables = await database.$client<{ name: string }[]>`
    select table_name as name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`
  return JSON.stringify(await Promise.all(tables.map(({ name }) => database.$client.unsafe(`select * from "${name}"`))))
}

type GatewayLog = { model: string; metadata: Record<string, string>; selected_key_id: string }
export const gatewayLogsOf = async (
  gateway: { call: <Result>(path: string) => Promise<Result> },
  query: string,
  minimum = 1,
) => {
  const metadataFilters = [...new URLSearchParams(query)].filter(([name]) => name.startsWith('metadata_'))
  let logs: GatewayLog[] = []
  await waitFor(async () => {
    logs = ((await gateway.call<{ logs: GatewayLog[] | null }>(`/api/logs?${query}&limit=100`)).logs ?? []).filter(
      (log) => metadataFilters.every(([name, value]) => log.metadata?.[name.replace('metadata_', '')] === value),
    )
    return logs.length >= minimum
  }, 15_000)
  return logs
}

export const addLlmKey = async (userId: string, provider: string, secret = `fake-key-${crypto.randomUUID()}`) => {
  const { app, database } = await openedTestApp()
  const response = await app.request('/api/llm-credentials', {
    method: 'POST',
    headers: { authorization: `Bearer ${await sessionTokenOf(database, acme, userId)}` },
    body: JSON.stringify({ provider, secret }),
  })
  if (response.status !== 201) throw new Error(`Adding the ${provider} key of ${userId} answered ${response.status}`)
}

export const virtualKeyOf = async (userId: string) => {
  const { database, gateway } = await openedTestApp()
  const [row] = await database.$client`
    select virtual_key_id from member_gateway_keys where workspace_id = ${acme} and user_id = ${userId}`
  return (
    await gateway.call<{
      virtual_key: {
        id: string
        name: string
        value: string
        mcp_configs: { mcp_client: { name: string }; tools_to_execute: string[] }[]
        provider_configs: { keys: { key_id: string }[] }[]
      }
    }>(`/api/governance/virtual-keys/${row?.virtual_key_id}`)
  ).virtual_key
}

export const waitingOnLock = async (database: Database) =>
  (
    await database.$client`
      select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database() limit 1`
  ).length > 0

export const isBlockedBy = async (database: Database, blockingPid: number | undefined) =>
  (
    await database.$client`
      select 1 from pg_stat_activity
      where datname = current_database() and ${blockingPid ?? 0}::int = any(pg_blocking_pids(pid)) limit 1`
  ).length > 0

export const newChat = async ({
  ownerId = alice,
  type = 'runtime',
  visibility = type === 'runtime' ? 'private' : 'public',
  harness = null,
  id = `chat-${crypto.randomUUID()}`,
  participants = [],
}: {
  ownerId?: string
  type?: 'runtime' | 'channel'
  visibility?: 'public' | 'private'
  harness?: string | null
  id?: string
  participants?: { memberId: string; roleId: string }[]
} = {}) => {
  const { database } = await openedTestApp()
  await database.$client.begin(async (sql) => {
    await sql`
      insert into chats (workspace_id, id, type, visibility, owner_kind, owner_user_id, name, local_session, harness, archived, created_at)
      values (${acme}, ${id}, ${type}, ${visibility}, 'user', ${ownerId}, 'Runtime chat', ${harness !== null}, ${harness}, false, now())`
    for (const { memberId, roleId } of [{ memberId: ownerId, roleId: 'owner' }, ...participants])
      await sql`
        insert into chat_participants (workspace_id, chat_id, user_id, role_id)
        values (${acme}, ${id}, ${memberId}, ${roleId})`
  })
  return chatId(id)
}

const chatAccessRoles = [
  { role: 'outsider', name: 'a non-participant of a private chat', userId: bob, roleId: null, isPublic: false },
  { role: 'reader', name: 'a reader', userId: lee, roleId: 'reader', isPublic: false },
  { role: 'prompter', name: 'a prompter', userId: bob, roleId: 'prompter', isPublic: false },
  { role: 'editor', name: 'an editor', userId: bob, roleId: 'editor', isPublic: false },
  { role: 'owner', name: 'the owner', userId: alice, roleId: 'owner', isPublic: false },
  { role: 'public', name: 'a non-participant of a public channel', userId: lee, roleId: null, isPublic: true },
] as const
type ChatAccessRole = (typeof chatAccessRoles)[number]
export const chatAccessRows = (allowedRoles: readonly ChatAccessRole['role'][]) =>
  chatAccessRoles.map((role) => ({
    ...role,
    member: { workspaceId: acme, userId: role.userId },
    isAllowed: allowedRoles.includes(role.role),
  }))
export const chatAs = (
  role: { isPublic: boolean; roleId: string | null; userId: string },
  type: 'runtime' | 'channel' = 'runtime',
) =>
  newChat({
    type: role.isPublic ? 'channel' : type,
    visibility: role.isPublic ? 'public' : 'private',
    participants: role.roleId && role.roleId !== 'owner' ? [{ memberId: role.userId, roleId: role.roleId }] : [],
  })
export const missingPermission = (permission: ChatPermission) =>
  failedWith(`You need the ${permission} permission on this chat`)
export const posters = ['prompter', 'editor', 'owner', 'public'] as const
export const readers = ['reader', 'prompter', 'editor', 'owner', 'public'] as const
export const addParticipant = async (chatId: string, memberId: string, roleId: string) =>
  (await openedTestApp()).database.$client`
    insert into chat_participants (workspace_id, chat_id, user_id, role_id) values (${acme}, ${chatId}, ${memberId}, ${roleId})`
export const messageRow = async (id: string) =>
  (await openedTestApp()).database.query.messages.findFirst({ where: { id } })
export const jobsOf = async (messageId: string) =>
  (await (await openedTestApp()).database.select().from(jobs)).filter(
    (job) => (job.payload as { messageId: string }).messageId === messageId,
  )
export const jobStatesOf = async (type: string, payload: object) => {
  const { database } = await openedTestApp()
  const rows = await database.$client<{ state: string }[]>`
    select state from jobs where type = ${type} and payload @> ${JSON.stringify(payload)}::jsonb`
  return rows.map(({ state }) => state)
}
export const jobDone = (type: string, payload: object) =>
  waitFor(async () => {
    const states = await jobStatesOf(type, payload)
    return states.length > 0 && states.every((state) => state === 'done')
  }, 15_000)
export const countOf = async () => {
  const { database } = await openedTestApp()
  return {
    messages: (await database.query.messages.findMany()).length,
    events: (await database.select().from(events)).length,
    jobs: (await database.select().from(jobs)).length,
    chats: (await database.query.chats.findMany()).length,
  }
}
export const sendTo = async (member: typeof aliceInAcme, chatId: string, id: string, text: string) =>
  (await openedTestApp()).resultOf(member, 'conversation.sendMessage', {
    workspaceId: member.workspaceId,
    id,
    chatId,
    text,
  })
export const writtenMessage = async (chatId: string, authorId: string) => {
  const id = `message-${crypto.randomUUID()}`
  await (await openedTestApp()).database.$client`
    insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, created_at)
    values (${acme}, ${chatId}, ${id}, 1, 'member', ${authorId}, 'Written before', now())`
  return id
}
export const replyTo = async (
  member: typeof aliceInAcme,
  chatId: string,
  threadRootId: string,
  id = `message-${crypto.randomUUID()}`,
) =>
  (await openedTestApp()).resultOf(member, 'conversation.sendMessage', {
    workspaceId: acme,
    id,
    chatId,
    text: 'In the thread',
    threadRootId,
  })
export const rootIn = async (chatId: string) => {
  const root = `message-${crypto.randomUUID()}`
  await sendTo(aliceInAcme, chatId, root, 'Root')
  return root
}

export const delegationTokenOn = async (chatId: string) => {
  const subToken = `dl_${crypto.randomUUID().replaceAll('-', '')}`
  const tokenHash = createHash('sha512').update(JSON.stringify(subToken)).digest('hex')
  await (await openedTestApp()).database.$client`
    insert into delegations (workspace_id, chat_id, id, prompt_id, task, effort_hint, policy, model, reason, status, token_hash, created_at)
    select workspace_id, id, ${crypto.randomUUID()}, agent_turn_message_id, 'Look up', 'small', 'auto', 'mistral/mistral-small-latest', 'asked', 'running', ${tokenHash}, now()
    from chats where id = ${chatId}`
  return subToken
}

export const testSpyriaAgentImage = `sha256:${'0'.repeat(64)}`

export const runtimeTurn = async (host: { id: string }, prompterId: string | null, ownerId = alice) => {
  const { database } = await openedTestApp()
  const promptId = `message-${crypto.randomUUID()}`
  const token = `runtime-token-${crypto.randomUUID()}`
  const turnChatId = await newChat({
    ownerId,
    participants: prompterId && prompterId !== ownerId ? [{ memberId: prompterId, roleId: 'prompter' }] : [],
  })
  await database.$client.begin(async (sql) => {
    await sql`
      insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, created_at)
      values (${acme}, ${turnChatId}, ${promptId}, 1, 'member', ${prompterId ?? ownerId}, 'Go', now())`
    await sql`
      insert into events (workspace_id, chat_id, id, seq, type, actor, payload, created_at)
      values (${acme}, ${turnChatId}, ${promptId}, 1, 'message.posted', ${prompterId ?? ownerId}, '{}', now())`
    await sql`
      insert into runtimes (workspace_id, id, chat_id, host_id, state, host_online, image, llm_token_hash, last_active_at, created_at, state_changed_at)
      values (${acme}, ${crypto.randomUUID()}, ${turnChatId}, ${host.id}, 'running', true, ${testSpyriaAgentImage}, ${sha512(token)}, now(), now(), now())`
    if (prompterId)
      await sql`
        update chats set agent_turn_message_id = ${promptId}, agent_turn_prompter_id = ${prompterId} where id = ${turnChatId}`
  })
  return { chatId: turnChatId, token, promptId }
}

export const startAgentStack = async ({
  routing = false,
  llm,
  now,
  resumeAfterMilliseconds,
  approvalWindowMilliseconds,
  spyriaAgentImage = testSpyriaAgentImage,
  promptsWaitingAfterHello = false,
  github,
  gatewayUrlOf,
  secretsKeyring = testSecretsKeyring,
  billing,
}: {
  routing?: boolean
  llm?: Parameters<typeof createAgentBridge>[0]['llm']
  now?: () => number
  resumeAfterMilliseconds?: number
  approvalWindowMilliseconds?: number
  spyriaAgentImage?: string
  promptsWaitingAfterHello?: boolean
  github?: GitHubDependencies
  gatewayUrlOf?: () => string
  secretsKeyring?: SecretsKeyring
  billing?: Billing
} = {}) => {
  const testApp = await openSharedTestApp()
  const { database, llmGateway } = testApp
  const rateLimiter = createRateLimiter(testAuthSettings.rateLimits)
  const reconciledHellosByHost = new Map<string, number>()
  const runtimeHosts = createRuntimeHostGateway({
    secretsKeyring,
    databases: () => [database],
    spyriaAgentImage,
    relayModelCall: routing
      ? createModelCallRelay({ llmGateway, gatewayUrlOf, agentBridge: () => agentBridge, limit: rateLimiter })
      : undefined,
    afterHello: async (helloDatabase, host) => {
      reconciledHellosByHost.set(host.hostId, (reconciledHellosByHost.get(host.hostId) ?? 0) + 1)
      if (promptsWaitingAfterHello) await agentBridge.forDatabase(helloDatabase).resumeHost(host)
    },
  })
  const agentBridge = createAgentBridge({
    sandboxProvider: runtimeHosts.sandboxProvider,
    llm,
    now,
    resumeAfterMilliseconds,
    devLoopPollMilliseconds: 100,
    approvalWindowMilliseconds,
    spyriaAgentImage,
    sessionClassifierOf: routing ? sessionClassifierOf(llmGateway, { timeoutMilliseconds: 300 }) : undefined,
    reopenDelayMilliseconds: 50,
    repositoryCheckoutsOf: github && ((checkoutDatabase) => createGitHubCheckouts(checkoutDatabase, github)),
    billing,
  })
  const app = createApp({
    database,
    ...testAuthSettings,
    rateLimiter,
    llmGateway: routing ? llmGateway : undefined,
    runtimeHosts,
    agentBridge,
    spyriaAgentImage,
    github,
  })
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket: serverWebSocket })
  const worker = startJobWorker(database, {
    pollIntervalMilliseconds: 5,
    retryDelayMilliseconds: 100,
    cleanupRetryDelayMilliseconds: 100,
    maximumCleanupRetryDelayMilliseconds: 400,
    sandboxProvider: runtimeHosts.sandboxProvider,
    agentBridge,
    billing,
  })
  const { fakeHost, disconnectFakeHosts } = createFakeHosts({
    port: Number(server.port),
    database,
    reconciledHellosOf: (hostId) => reconciledHellosByHost.get(hostId) ?? 0,
  })
  const browserSockets: WebSocket[] = []
  const relays: ReturnType<typeof createSpyriaAgentRelay>[] = []
  afterEach(async () => {
    for (const socket of browserSockets.splice(0)) socket.close()
    testApp.setFakeLlmScript(undefined)
    testApp.holds.releaseAll()
    await disconnectFakeHosts()
    await Promise.all(relays.splice(0).map((relay) => relay.stop()))
  })
  afterAll(async () => {
    await worker.stop()
    await agentBridge.release(database)
    void server.stop(true)
  })
  type Message = Awaited<ReturnType<typeof database.query.messages.findMany>>[number]
  const mutate = (member: { workspaceId: string; userId: string }, name: string, args: Record<string, unknown>) =>
    requestMutation(app, database, member, name, args)
  const turnOf = async (chat: ChatId) =>
    (await database.$client`select agent_turn_message_id from chats where id = ${chat}`)[0]?.agent_turn_message_id
  const repliesTo = async <Field extends keyof Message = 'kind' | 'body'>(
    messageId: string,
    fields = ['kind', 'body'] as Field[],
  ) =>
    (await database.query.messages.findMany({ where: { replyToId: messageId }, orderBy: { seq: 'asc' } })).map(
      (reply) => Object.fromEntries(fields.map((field) => [field, reply[field]])) as Pick<Message, Field>,
    )
  const storedAgentEventsOf = async (chat: ChatId) =>
    (await database.select().from(events))
      .filter((event) => event.chatId === chat && event.type === 'agent.event')
      .toSorted((first, second) => first.seq - second.seq)
  const openStream = async (
    chat: ChatId,
    { workspaceId = acme as string, token }: { workspaceId?: string; token?: string } = {},
  ) => {
    const socket = new WebSocket(`ws://localhost:${server.port}/api/stream`)
    browserSockets.push(socket)
    const frames: string[] = []
    const subscribed = Promise.withResolvers<void>()
    const subscribedChatIds: string[] = []
    const closed = new Promise<number>((resolve) => socket.addEventListener('close', (event) => resolve(event.code)))
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data))
      if (!frame.subscribed) return frames.push(String(message.data))
      subscribedChatIds.push(frame.chatId)
      subscribed.resolve()
    }
    await new Promise((resolve) => socket.addEventListener('open', resolve))
    if (token !== '')
      socket.send(
        JSON.stringify({ type: 'auth', token: token ?? (await sessionTokenOf(database, workspaceId, alice)) }),
      )
    socket.send(JSON.stringify({ type: 'subscribe', chatId: chat }))
    const resubscribe = async () => {
      const before = subscribedChatIds.length
      socket.send(JSON.stringify({ type: 'unsubscribe', chatId: chat }))
      socket.send(JSON.stringify({ type: 'subscribe', chatId: chat }))
      await waitFor(() => subscribedChatIds.length > before)
    }
    const subscribeTo = async (otherChat: ChatId) => {
      const before = subscribedChatIds.length
      socket.send(JSON.stringify({ type: 'subscribe', chatId: otherChat }))
      await waitFor(() => subscribedChatIds.slice(before).includes(otherChat))
    }
    return {
      frames,
      closed,
      subscribed: subscribed.promise,
      subscribedChatIds,
      resubscribe,
      subscribeTo,
      authenticate: (renewedToken: string) => socket.send(JSON.stringify({ type: 'auth', token: renewedToken })),
      close: () => socket.close(),
    }
  }
  return {
    ...testApp,
    app,
    server,
    runtimeHosts,
    agentBridge,
    worker,
    fakeHost,
    agentHost: async (
      name: string,
      {
        ownerId,
        signedIn,
        relayLimitMilliseconds,
        routesModelCalls = false,
        containerAgentOf = (relay) => relay.containerAgent,
        ...relayOptions
      }: Omit<NonNullable<Parameters<typeof createSpyriaAgentRelay>[0]>, 'modelCall'> & {
        ownerId?: string
        signedIn?: string[]
        relayLimitMilliseconds?: number
        routesModelCalls?: boolean
        containerAgentOf?: (relay: ReturnType<typeof createSpyriaAgentRelay>) => ContainerAgent
      } = {},
    ) => {
      const relay = createSpyriaAgentRelay({
        ...relayOptions,
        modelCall: routesModelCalls ? () => host.modelCall : undefined,
      })
      relays.push(relay)
      const host = await fakeHost(name, {
        containerAgent: containerAgentOf(relay),
        ownerId,
        signedIn,
        relayLimitMilliseconds,
      })
      return { relay, host, launches: () => relay.created as Launch[] }
    },
    mutate,
    newRuntimeChat: newChat,
    prompt: async (chat: ChatId, text: string, member = aliceInAcme, attachments: object[] = []) => {
      const id = `message-${crypto.randomUUID()}`
      expect(
        await mutate(member, 'conversation.sendMessage', { workspaceId: acme, id, chatId: chat, text, attachments }),
      ).toEqual(succeeded)
      return id
    },
    turnOf,
    turnIs: (chat: ChatId, promptId: string | null) => waitFor(async () => (await turnOf(chat)) === promptId, 15_000),
    repliesTo,
    finished: async (
      promptId: string,
      chat: ChatId,
      timeoutMilliseconds?: number,
      expectedText = 'Hello from the stub',
    ) => {
      const replies = () => repliesTo(promptId, ['kind', 'body', 'step'])
      await waitFor(
        async () => (await replies()).some((reply) => reply.body.includes(expectedText)),
        timeoutMilliseconds,
      )
      await waitFor(async () => (await turnOf(chat)) === null, timeoutMilliseconds)
      return replies()
    },
    commandShown: (promptId: string, timeoutMilliseconds?: number) =>
      waitFor(async () => (await repliesTo(promptId)).some((reply) => reply.body === 'command'), timeoutMilliseconds),
    decisionsOf: (chat: ChatId, columns: string[]) =>
      database.$client`
        select ${database.$client(columns)} from routing_decisions
        where workspace_id = ${acme} and chat_id = ${chat} order by created_at`,
    answered: (messageId: string, count = 1) =>
      waitFor(async () => (await repliesTo(messageId)).length >= count, 15_000),
    jobStatesOf,
    jobDone,
    storedAgentEventsOf,
    sessionsStartedOf: async (chat: ChatId) =>
      (await storedAgentEventsOf(chat))
        .map((event) => (event.payload as { event: { update: Record<string, unknown> } }).event.update)
        .filter((update) => update.sessionUpdate === 'session_started'),
    runtimeOf: async (chat: ChatId) => {
      const [row] = await database.$client`select * from runtimes where chat_id = ${chat}`
      if (!row) throw new Error(`No runtime for ${chat}`)
      return row
    },
    subscribedFrames: async (chat: ChatId) => {
      const { frames, subscribed } = await openStream(chat)
      await subscribed
      return frames
    },
    openStream,
  }
}

export type { ContainerAgent, FakeContainer, Launch, ModelCall }

const fakeHostGatewayUrl = 'http://fake-gateway-relay.test:4000/v1'
type HostCommand = {
  op: string
  runtimeId?: string
  image?: string
  apiKey?: string
  packageCacheKey?: string
  snapshotKey?: string
  browserKey?: string
  signInHours?: number
  keep?: string[]
}
class FakeRuntimeMissing extends Error {
  constructor(readonly runtimeId: string) {
    super('refused: the runtime is not running')
  }
}
const runtimeMissingOf = ({ runtimeId }: { runtimeId?: string }, container?: FakeContainer) => ({
  error: container ? 'refused: the runtime is not running' : 'refused: the runtime container is missing',
  missingRuntimeId: runtimeId,
})
export type FakeHost = Awaited<ReturnType<ReturnType<typeof createFakeHosts>['fakeHost']>>

export const asMember = async (userId: string, method: string, path: string, body?: object, workspaceId = acme) => {
  const { app, database } = await openedTestApp()
  const response = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${await sessionTokenOf(database, workspaceId, userId)}` },
    body: body && JSON.stringify(body),
  })
  const browserCookie = response.headers.get('set-cookie')?.split(';')[0]
  return { status: response.status, body: await response.text(), ...(browserCookie && { browserCookie }) }
}
export const setUpTestToolServers = async (gateway: ReturnType<typeof createLlmGateway>, fakeMcpOrigin: string) => {
  const existing = (await gateway.toolServers()).map(({ name }) => name)
  for (const { gatewayName } of testSignInServers.filter(({ gatewayName }) => !existing.includes(gatewayName))) {
    const { setupId, authorizeUrl } = await gateway.startMemberToolServer({
      name: gatewayName,
      url: `${fakeMcpOrigin}/mcp`,
    })
    await logInToFakeToolServer(gateway)(authorizeUrl)
    await gateway.finishMemberToolServer(gatewayName, setupId)
  }
  if (!existing.includes(sharedToolServer))
    await gateway.addToolServer({ name: sharedToolServer, url: `${fakeMcpOrigin}/shared/mcp` })
}
export const logInToFakeToolServer =
  (gateway: { finishToolConsent(callbackQuery: string): Promise<boolean> }) => async (authorizeUrl: string) => {
    const authorized = await fetch(authorizeUrl, { redirect: 'manual' })
    await gateway.finishToolConsent(new URL(authorized.headers.get('location') ?? '').search)
  }
export const connectionPath = (action: string) => `/api/tool-connections/fake/${action}`
export const consentThroughSpyria = async (
  started: { body: string; browserCookie?: string },
  toolCookie: string,
  browserCookie = started.browserCookie ?? '',
) => {
  const { app } = await openedTestApp()
  const authorized = await fetch(JSON.parse(started.body).authorizeUrl, {
    redirect: 'manual',
    headers: { cookie: toolCookie },
  })
  const callback = new URL(authorized.headers.get('location') ?? '')
  const page = await app.request(`${callback.pathname}${callback.search}`, { headers: { cookie: browserCookie } })
  return { callbackPath: callback.pathname, status: page.status, page: await page.text() }
}
export const connectMember = async (memberId: string, cookie: string) => {
  const started = await asMember(memberId, 'POST', connectionPath('connect'))
  expect(started.status).toBe(200)
  const consent = await consentThroughSpyria(started, cookie)
  expect(consent.page).toContain('"connected":true')
  expect(await asMember(memberId, 'POST', connectionPath('refresh'))).toEqual({ status: 204, body: '' })
  await waitFor(async () =>
    (await connectionRows()).some((row) => row.user_id === memberId && row.status === 'Connected'),
  )
}
export const toolConnectionSyncsSettled = async () => {
  const { database } = await openedTestApp()
  await waitFor(
    async () =>
      (
        await database.$client`
          select 1 from jobs where workspace_id = ${acme} and type = 'profile.tool-connections-sync'
            and state in ('queued', 'running') limit 1`
      ).length === 0,
  )
}
export const connectAlice = (cookie: string) => connectMember(alice, cookie)
export const connectionRows = async () => [
  ...(await (
    await openedTestApp()
  ).database.$client`
    select signed_in.user_id, connection.name as tool, signed_in.status
    from tool_connections signed_in join workspace_connections connection
      on connection.workspace_id = signed_in.workspace_id and connection.id = signed_in.connection_id
    where connection.id = 'connection-fake'`),
]
export const rpcOf = (method: string, params: object = {}) => JSON.stringify({ jsonrpc: '2.0', id: 7, method, params })
export const mcpCall = async (
  host: FakeHost,
  token: string,
  body: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
  path = '/mcp',
) => {
  const answer = await host.modelCall({
    signal,
    path,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body,
  })
  return { status: answer.status, body: answer.body, result: JSON.parse(answer.body || '{}').result }
}
export const whoami = rpcOf('tools/call', { name: 'fake-whoami', arguments: {} })
export const lookup = rpcOf('tools/call', { name: `${sharedToolServer}-lookup`, arguments: {} })
export const textOf = (result: { content?: { text: string }[] }) =>
  result?.content?.map((part) => part.text).join('') ?? ''
export const promptedBy = async (chatId: string, prompterId: string) =>
  (await openedTestApp()).database.$client`update chats set agent_turn_prompter_id = ${prompterId} where id = ${chatId}`
const gibibyte = 1024 ** 3
const sha512 = (value: string) => createHash('sha512').update(value).digest('hex')

export const fakeHostVersion = 'test'
export const fakeHostProtocolVersion = 7
const fakeHostHeartbeatMilliseconds = 60 * 60_000
export const fakeAgentProtocolVersion = 4

type FakeBrowserMessage = Record<string, unknown> & { type?: string; command?: string; id?: number }
export const fakeBrowserFrame =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
export const fakeBrowserSnapshot = '- button "Place order" [ref=e1]\n- button "Menu" [ref=e2]'
const fakeBrowserAnswerOf = (message: FakeBrowserMessage) => {
  if (message.command === 'snapshot') return fakeBrowserSnapshot
  if (message.command === 'would_submit') return message.ref === 'e1'
  if (message.command === 'open') return `Opened Example (${message.url})`
  return `${message.command} done`
}
export const fakeBrowserImageFile = 'f'.repeat(32)
export const fakeBrowserMissingRef = 'e9'
const createFakeBrowsers = () => {
  const received = new Map<string, FakeBrowserMessage[]>()
  const outputs = new Map<string, (message: object) => void>()
  const files = new Map<string, Buffer>()
  let failingStarts = 0
  return {
    files,
    failNextStart: () => {
      failingStarts += 1
    },
    received: (browserKey: string) => received.get(browserKey) ?? [],
    readFile: ({ fileId, send, close }: { fileId: string; send(data: string): void; close(): void }) => {
      const file = files.get(fileId)
      if (file) send(file.toString('base64'))
      close()
    },
    keys: () => [...received.keys()],
    emit: (browserKey: string, message: object) => outputs.get(browserKey)?.(message),
    connect: ({ browserKey, send }: { browserKey: string; send(data: string): void }) => {
      const messages = received.get(browserKey) ?? []
      received.set(browserKey, messages)
      const emit = (message: object) => send(JSON.stringify(message))
      outputs.set(browserKey, emit)
      return {
        onMessage: (data: string) => {
          const message = JSON.parse(data) as FakeBrowserMessage
          messages.push(message)
          if (message.type === 'settings' && failingStarts > 0) {
            failingStarts -= 1
            return emit({ type: 'failed', error: 'The virtual display did not start' })
          }
          if (message.type === 'settings') return emit({ type: 'ready' })
          if (message.type === 'watch') {
            emit({ type: 'page', url: 'https://example.com/', title: 'Example' })
            return emit({ type: 'frame', data: fakeBrowserFrame, width: 800, height: 600 })
          }
          if (message.command === 'open') emit({ type: 'visited', url: message.url })
          if (message.command === 'screenshot') {
            files.set(fakeBrowserImageFile, Buffer.from('image'))
            return emit({ id: message.id, result: { text: 'Screenshot of Example', imageFile: fakeBrowserImageFile } })
          }
          if (message.command === 'would_submit' && message.ref === fakeBrowserMissingRef)
            return emit({ id: message.id, error: 'No element has this ref' })
          if (typeof message.command === 'string') emit({ id: message.id, result: fakeBrowserAnswerOf(message) })
        },
        onClose: () => outputs.delete(browserKey),
      }
    },
  }
}

export const createFakeHosts = ({
  port,
  database,
  reconciledHellosOf,
}: {
  port: number
  database: Database
  reconciledHellosOf?: (hostId: string) => number
}) => {
  const connectedHosts = new Set<FakeHost>()
  const hostStatus = async (hostId: string) =>
    (await database.$client`select status from runtime_hosts where id = ${hostId}`)[0]?.status
  const fakeHost = async (
    name: string,
    {
      memoryGibibytes = 8,
      containerAgent,
      boot = async () => {},
      ownerId,
      signedIn = [],
      relayLimitMilliseconds,
      agentProtocolVersion = fakeAgentProtocolVersion,
    }: {
      memoryGibibytes?: number
      containerAgent?: ContainerAgent
      boot?: () => Promise<unknown>
      ownerId?: string
      signedIn?: string[]
      relayLimitMilliseconds?: number
      agentProtocolVersion?: number
    } = {},
  ) => {
    const id = crypto.randomUUID()
    const token = sha512(id)
    let currentSignIns = signedIn
    const credentialsChangedAt = Object.fromEntries(signedIn.map((tool) => [tool, 1]))
    await database.$client`
      insert into runtime_hosts (workspace_id, id, name, token_hash, status, running_runtimes, created_by, owner_id, created_at)
      values (${acme}, ${id}, ${name}, ${sha512(token)}, 'offline', 0, ${ownerId ?? alice}, ${ownerId ?? null}, now())`
    const containers = new Map<string, FakeContainer>()
    const commands: HostCommand[] = []
    const heldReplies = new Map<string, Promise<void>>()
    const failingOps = new Set<string>()
    const installedHarnesses = new Set<string>()
    let installFailure: string | undefined
    const streams = new Map<number, ReturnType<ContainerAgent['connect']>>()
    const modelCalls = new Map<
      number,
      { frames: HostFrame[]; done: () => void; onChunk?: (data: string) => void; onHead?: (status?: number) => void }
    >()
    const receivedFrames: string[] = []
    const browsers = createFakeBrowsers()
    let nextModelCallId = 1
    const run = (op: string, { runtimeId = '', apiKey = '', harness = '' }: Record<string, string>) => {
      if (failingOps.has(op)) throw new Error(`${op} failed`)
      if (op === 'installed') return installedHarnesses.has(harness)
      if (op === 'install' && installFailure) throw new Error(installFailure)
      if (op === 'install') installedHarnesses.add(harness)
      const container = containers.get(runtimeId)
      if (op === 'browser_start' && container && !container.running) throw new FakeRuntimeMissing(runtimeId)
      if (op === 'create' || op === 'recreate') containers.set(runtimeId, { running: false, apiKey })
      if (op === 'start' && container) {
        Object.assign(container, { running: true, isBooted: false })
        void boot().then(() => {
          container.isBooted = true
        })
      }
      if ((op === 'stop' || op === 'remove') && container) {
        container.running = false
        containerAgent?.stopped?.(container)
      }
      if (op === 'remove') containers.delete(runtimeId)
      if (op === 'status') return container ? (container.running ? 'running' : 'stopped') : 'missing'
      if (op === 'list') return [...containers.keys()]
      return null
    }
    let socket: WebSocket | undefined
    let closed = Promise.resolve()
    const host = {
      id,
      containers,
      commands,
      failing: (op: string) => failingOps.add(op),
      installedHarnesses,
      failInstall: (reason: string | undefined) => {
        installFailure = reason
      },
      hold: (op: string) => {
        const { promise, resolve } = Promise.withResolvers<void>()
        heldReplies.set(op, promise)
        return resolve
      },
      receivedFrames,
      browsers,
      modelCall: (async ({
        method = 'POST',
        path = '/v1/chat/completions',
        headers = {},
        body = '',
        onChunk,
        onHead,
        signal,
        timeoutMilliseconds = 20_000,
      }) => {
        const sid = nextModelCallId++
        const { promise, resolve } = Promise.withResolvers<void>()
        const frames: HostFrame[] = []
        const cancel = () => {
          socket?.send(JSON.stringify({ type: 'gw_cancel', sid }))
          resolve()
        }
        signal?.addEventListener('abort', cancel)
        modelCalls.set(sid, { frames, done: resolve, onChunk, onHead })
        socket?.send(JSON.stringify({ type: 'gw_req', sid, method, path, headers, body }))
        const isAnswered = await Promise.race([
          promise.then(() => true),
          Bun.sleep(timeoutMilliseconds).then(() => false),
        ])
        if (!isAnswered)
          console.error(`A fake host model call to ${path} got no answer within ${timeoutMilliseconds} ms`)
        signal?.removeEventListener('abort', cancel)
        modelCalls.delete(sid)
        const head = frames.find((frame) => frame.type === 'gw_head')
        return {
          status: head?.status,
          body: frames.map((frame) => frame.data ?? '').join(''),
          ended: frames.at(-1)?.type,
        }
      }) satisfies ModelCall,
      lifecycleCommands: () =>
        commands.filter(({ op }) => ['create', 'recreate', 'start', 'stop', 'remove'].includes(op)).map(({ op }) => op),
      closed: () => closed,
      signIn: (tools: string[]) => {
        currentSignIns = tools
        for (const tool of tools) credentialsChangedAt[tool] = (credentialsChangedAt[tool] ?? 0) + 1
      },
      connect: async ({ afterHello }: { afterHello?: () => void } = {}) => {
        const reconciledBefore = reconciledHellosOf?.(id) ?? 0
        const opened = new WebSocket(`ws://localhost:${port}/host`)
        socket = opened
        closed = new Promise((resolve) => opened.addEventListener('close', () => resolve()))
        const send = (frame: object) => opened.send(JSON.stringify(frame))
        const incomingRequests = new Map<number, { request: HostFrame; parts: string[] }>()
        const answerHttp = (request: HostFrame) => {
          const container = containers.get(request.runtimeId ?? '')
          if (!container?.running)
            return send({ type: 'http_res', sid: request.sid, ...runtimeMissingOf(request, container) })
          const isReadyProbe = request.path === '/ready'
          const isReady = isReadyProbe && container.isBooted !== false
          const answered = !isReadyProbe
            ? Promise.resolve(
                containerAgent?.respond(request as Parameters<ContainerAgent['respond']>[0], container),
              ).catch((error: Error) => ({ error: error.message }))
            : undefined
          const limited =
            relayLimitMilliseconds === undefined
              ? answered
              : Promise.race([
                  answered,
                  Bun.sleep(relayLimitMilliseconds).then(() => ({ error: 'The operation timed out.' })),
                ])
          void Promise.resolve(limited).then((response) =>
            send({
              type: 'http_res',
              sid: request.sid,
              status: isReady ? 200 : 503,
              headers: {},
              body: isReady
                ? JSON.stringify({
                    status: 'ready',
                    agentVersion: fakeHostVersion,
                    protocolVersion: agentProtocolVersion,
                  })
                : '',
              ...(response as object),
            }),
          )
        }
        opened.onmessage = (message) => {
          receivedFrames.push(String(message.data))
          const frame = JSON.parse(String(message.data)) as HostFrame
          const modelCall = modelCalls.get(frame.sid ?? 0)
          if (modelCall && frame.type.startsWith('gw_')) {
            modelCall.frames.push(frame)
            if (frame.type === 'gw_head') modelCall.onHead?.(frame.status)
            if (frame.type === 'gw_chunk') modelCall.onChunk?.(frame.data ?? '')
            if (frame.type === 'gw_end' || frame.type === 'gw_error') modelCall.done()
            return
          }
          const container = containers.get(frame.runtimeId ?? '')
          if (frame.type === 'ping') send({ type: 'pong' })
          if (frame.type === 'cmd') {
            const op = frame.op ?? ''
            commands.push({ op, ...frame.args })
            const held = heldReplies.get(op)
            heldReplies.delete(op)
            void (held ?? Promise.resolve()).then(() => {
              try {
                send({ type: 'res', id: frame.id, data: run(op, frame.args ?? {}) })
              } catch (error) {
                send({
                  type: 'res',
                  id: frame.id,
                  error: (error as Error).message,
                  ...(error instanceof FakeRuntimeMissing && { missingRuntimeId: error.runtimeId }),
                })
              }
            })
          }
          const sid = frame.sid ?? 0
          if (frame.type === 'http') incomingRequests.set(sid, { request: frame, parts: [] })
          if (frame.type === 'http_body') incomingRequests.get(sid)?.parts.push(frame.data ?? '')
          const incoming = frame.type === 'http_end' ? incomingRequests.get(sid) : undefined
          if (incoming) {
            incomingRequests.delete(sid)
            const body = Buffer.concat(incoming.parts.map((part) => Buffer.from(part, 'base64'))).toString('utf8')
            const request = { ...incoming.request, body: body === '' ? undefined : body }
            receivedFrames.push(JSON.stringify(request))
            answerHttp(request)
          }
          const { browserKey, fileId } = frame as HostFrame & { browserKey?: string; fileId?: string }
          if (frame.type === 'ws_connect' && fileId !== undefined) {
            send({ type: 'ws_open', sid })
            browsers.readFile({
              fileId,
              send: (data) => send({ type: 'ws_msg', sid, data }),
              close: () => send({ type: 'ws_close', sid }),
            })
          } else if (frame.type === 'ws_connect' && browserKey !== undefined) {
            send({ type: 'ws_open', sid })
            streams.set(
              sid,
              browsers.connect({ browserKey, send: (data) => streams.has(sid) && send({ type: 'ws_msg', sid, data }) }),
            )
          } else if (frame.type === 'ws_connect' && containerAgent && container?.running) {
            send({ type: 'ws_open', sid })
            streams.set(
              sid,
              containerAgent.connect({
                path: frame.path ?? '',
                container,
                send: (data) => streams.has(sid) && send({ type: 'ws_msg', sid, data }),
                close: () => {
                  if (streams.delete(sid)) send({ type: 'ws_close', sid })
                },
              }),
            )
          } else if (frame.type === 'ws_connect')
            send({ type: 'ws_close', sid, ...(!container?.running && runtimeMissingOf(frame, container)) })
          if (frame.type === 'ws_msg') streams.get(sid)?.onMessage(frame.data ?? '')
          if (frame.type === 'ws_close') {
            streams.get(sid)?.onClose()
            streams.delete(sid)
          }
        }
        await new Promise((resolve) => opened.addEventListener('open', resolve))
        send({
          type: 'hello',
          token,
          gatewayUrl: fakeHostGatewayUrl,
          hostVersion: fakeHostVersion,
          protocolVersion: fakeHostProtocolVersion,
          heartbeatMilliseconds: fakeHostHeartbeatMilliseconds,
          ...(ownerId && { personal: true, signedIn: currentSignIns, credentialsChangedAt }),
          system: {
            cpus: 4,
            memoryBytes: memoryGibibytes * gibibyte,
            dockerVersion: '29.0.0',
            rootless: true,
            cgroupDriver: 'systemd',
            limitsEnforced: true,
          },
        })
        afterHello?.()
        await waitFor(async () => (await hostStatus(id)) === 'online')
        if (reconciledHellosOf) await waitFor(() => reconciledHellosOf(id) > reconciledBefore)
        connectedHosts.add(host)
      },
      disconnect: async () => {
        connectedHosts.delete(host)
        for (const stream of streams.values()) stream.onClose()
        streams.clear()
        socket?.close()
        await waitFor(async () => (await hostStatus(id)) !== 'online')
      },
    }
    await host.connect()
    return host
  }
  return {
    fakeHost,
    disconnectFakeHosts: async () => {
      for (const host of connectedHosts) await host.disconnect()
    },
  }
}
