import { afterAll, afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { schema } from '@spyria/db/zero'
import { createProfileJobs } from '@spyria/profile/server'
import { websocket } from 'hono/bun'
import { createAgentBridge } from './agent-bridge/bridge.ts'
import { createApp } from './app.ts'
import { startJobWorker } from './job-worker.ts'
import { createModelCallRelay } from './llm-relay.ts'
import { createRateLimiter } from './rate-limits.ts'
import { createRuntimeHostGateway } from './runtime-hosts/gateway.ts'
import { fakeAgentLlm } from './testing/fake-llm.ts'
import { sharedToolServer } from './testing/fake-mcp.ts'
import {
  acme,
  addLlmKey,
  alice,
  asMember,
  bob,
  captureConsole,
  captureLogs,
  connectAlice,
  connectionPath,
  connectionRows,
  consentThroughSpyria,
  createFakeHosts,
  everyStoredText,
  type FakeHost,
  isBlockedBy,
  lookup,
  mcpCall,
  openSharedTestApp,
  promptedBy,
  rejectionOf,
  rpcOf,
  runtimeTurn,
  sessionTokenOf,
  succeeded,
  testAuthSettings,
  testSecretsKeyring,
  textOf,
  toolConnectionSyncsSettled,
  virtualKeyOf,
  waitFor,
  whoami,
} from './testing/testing.ts'

setDefaultTimeout(30_000)
const { database, app, port, gateway, llmGateway, fakeMcp, resultOf } = await openSharedTestApp()
const { fakeHost, disconnectFakeHosts } = createFakeHosts({ port, database })
const worker = startJobWorker(database, { pollIntervalMilliseconds: 5, llmGateway })
afterEach(() => disconnectFakeHosts())
afterAll(async () => {
  await disconnectFakeHosts()
  await worker.stop()
})

const aliceAccount = `alice-${crypto.randomUUID().slice(0, 8)}`
const aliceCookie = `fake_mcp_user=${aliceAccount}`
beforeEach(async () => {
  await asMember(alice, 'POST', connectionPath('disconnect'))
  await toolConnectionSyncsSettled()
})
const checkAlice = () => asMember(alice, 'POST', '/api/tool-connections/check')
const postWithToken = async (token: string, path: string) => {
  const response = await app.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
  return { status: response.status, body: await response.text() }
}
const syncsRunFor = async (userId: string) =>
  (
    await database.$client`
      select 1 from jobs where type = 'profile.tool-connections-sync' and payload->>'memberId' = ${userId}`
  ).length
const fakeClientId = async () => (await llmGateway.toolServers()).find((server) => server.name === 'fake')?.id
const sessionsOf = async (virtualKeyId: string) =>
  (
    await gateway.call<{ sessions: { status: string }[] }>(
      `/api/mcp/sessions?virtual_key_id=${virtualKeyId}&mcp_client_id=${await fakeClientId()}`,
    )
  ).sessions
const removeKeysOf = async (userId: string) => {
  const credentials = await database.$client<{ id: string }[]>`
    select id from llm_credentials where workspace_id = ${acme} and user_id = ${userId}`
  for (const { id } of credentials)
    expect(
      await resultOf({ workspaceId: acme, userId }, 'profile.removeLlmCredential', {
        workspaceId: acme,
        credentialId: id,
      }),
    ).toEqual(succeeded)
  if (credentials.length > 0) await waitFor(async () => !(await virtualKeyOf(userId)).provider_configs?.length)
}

test('Connect grants the server on the member key, runs the consent through Spyria’s callback, and Disconnect deletes the gateway session', async () => {
  const providerKeysBefore = (await virtualKeyOf(alice)).provider_configs.flatMap((config) => config.keys)
  const started = await asMember(alice, 'POST', connectionPath('connect'))
  expect(started.status).toBe(200)
  const { authorizeUrl } = JSON.parse(started.body)
  expect(authorizeUrl).toMatch(/^http:\/\/localhost:\d+\/authorize\?/)
  const key = await virtualKeyOf(alice)
  expect(key.mcp_configs.map((config) => config.mcp_client.name)).toContain('fake')
  expect(key.provider_configs.flatMap((config) => config.keys)).toEqual(providerKeysBefore)

  const consent = await consentThroughSpyria(started, aliceCookie)
  expect(consent).toMatchObject({ callbackPath: '/gateway-oauth/api/oauth/callback', status: 200 })
  expect(consent.page).toContain('"connected":true')
  expect(await asMember(alice, 'POST', connectionPath('refresh'))).toEqual({ status: 204, body: '' })
  await toolConnectionSyncsSettled()
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Connected' }])
  expect((await sessionsOf(key.id)).map((session) => session.status)).toEqual(['active'])

  expect((await asMember(alice, 'POST', connectionPath('disconnect'))).status).toBe(204)
  expect(await sessionsOf(key.id)).toEqual([])
  await toolConnectionSyncsSettled()
  expect(await connectionRows()).toEqual([])
})

test('a Disconnect while a sync is about to store Connected leaves no connection once the syncs have run', async () => {
  await connectAlice(aliceCookie)
  const key = await virtualKeyOf(alice)
  const token = await sessionTokenOf(database, acme, alice)
  await database.$client.begin(async (held) => {
    const [blocking] = await held<{ pid: number }[]>`select pg_backend_pid() as pid`
    await held`select 1 from memberships where workspace_id = ${acme} and user_id = ${alice} for update`
    expect((await postWithToken(token, '/api/tool-connections/check')).status).toBe(204)
    await waitFor(() => isBlockedBy(database, blocking?.pid))
    expect((await postWithToken(token, connectionPath('disconnect'))).status).toBe(204)
  })
  await toolConnectionSyncsSettled()
  expect(await sessionsOf(key.id)).toEqual([])
  expect(await connectionRows()).toEqual([])
})

test('every refresh, check and Disconnect only queues the member’s sync, and a member has at most one sync waiting', async () => {
  const syncsOf = async (userId: string) =>
    (
      await database.$client<{ state: string }[]>`
        select state from jobs where type = 'profile.tool-connections-sync' and payload->>'memberId' = ${userId}
          and state in ('queued', 'running')`
    ).map(({ state }) => state)
  const token = await sessionTokenOf(database, acme, alice)
  await database.$client.begin(async (held) => {
    await held`select 1 from memberships where workspace_id = ${acme} and user_id = ${alice} for update`
    expect((await postWithToken(token, '/api/tool-connections/check')).status).toBe(204)
    await waitFor(async () => (await syncsOf(alice)).join() === 'running')
    for (const path of ['/api/tool-connections/check', connectionPath('refresh'), connectionPath('disconnect')])
      expect((await postWithToken(token, path)).status).toBe(204)
    expect((await syncsOf(alice)).toSorted()).toEqual(['queued', 'running'])
  })
  await toolConnectionSyncsSettled()
})

const runSync = (toolGateway: typeof llmGateway, memberId: string = alice, isLastAttempt = false) =>
  createProfileJobs(toolGateway)['profile.tool-connections-sync']({
    workspaceId: acme,
    payload: { memberId },
    isLastAttempt,
    transact: (work) => zeroDrizzle(schema, database).transaction(work),
  })

test('a sync whose check of one server fails keeps that server’s status, settles the others, then fails so the worker retries it', async () => {
  await connectAlice(aliceCookie)
  await database.$client`
    insert into tool_connections (workspace_id, user_id, connection_id, status)
    values (${acme}, ${alice}, 'connection-Slack', 'Connected')`
  const sync = runSync({
    ...llmGateway,
    isToolSessionAuthorized: async () => {
      throw new Error('The tool server did not answer')
    },
  })
  expect(String(await rejectionOf(sync))).toContain('The sign-ins to fake could not be checked with the gateway')
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Connected' }])
  expect(
    await database.$client`select 1 from tool_connections where user_id = ${alice} and connection_id = 'connection-Slack'`,
  ).toHaveLength(0)
})

test('the last attempt of a sync that still cannot check a server ends with a warning instead of a failed job, keeping the stored status', async () => {
  await connectAlice(aliceCookie)
  const logged = captureLogs()
  try {
    await runSync(
      {
        ...llmGateway,
        toolSessions: async () => {
          throw new Error('The gateway answered GET /api/mcp/sessions with 503')
        },
      },
      alice,
      true,
    )
    expect(logged.events.find(({ event }) => event === 'tool_connections.not_checked')).toMatchObject({
      severity: 'WARN',
      attributes: { 'workspace.id': acme, 'member.id': alice },
    })
  } finally {
    logged.restore()
  }
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Connected' }])
})

test('a Disconnect whose sync cannot read the gateway leaves the connection for the retry to clear, instead of finishing with it Connected', async () => {
  await connectAlice(aliceCookie)
  const key = await virtualKeyOf(alice)
  const server = (await llmGateway.toolServers()).find(({ name }) => name === 'fake')
  if (!server) throw new Error('The fake tool server is not on the gateway')
  for (const session of await llmGateway.toolSessions(key.id, server)) await llmGateway.removeToolSession(session.id)
  const failedSync = runSync({
    ...llmGateway,
    toolSessions: async () => {
      throw new Error('The gateway answered GET /api/mcp/sessions with 503')
    },
  })
  expect(String(await rejectionOf(failedSync))).toContain('could not be checked with the gateway')
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Connected' }])
  await runSync(llmGateway)
  expect(await connectionRows()).toEqual([])
})

test('a sync for a member who is no longer active writes nothing', async () => {
  const leaver = `member-leaver-${crypto.randomUUID()}`
  await database.$client`insert into users (id, email) values (${leaver}, ${`${leaver}@example.com`})`
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name, removed_at)
    values (${acme}, ${leaver}, 'member', 'Leaver', now())`
  await database.$client`
    insert into tool_connections (workspace_id, user_id, connection_id, status)
    values (${acme}, ${leaver}, 'connection-fake', 'Connected')`
  try {
    await runSync(llmGateway, leaver)
    expect([...(await database.$client`select status from tool_connections where user_id = ${leaver}`)]).toEqual([
      { status: 'Connected' },
    ])
  } finally {
    await database.$client`delete from tool_connections where user_id = ${leaver}`
  }
})

test('a refused consent shows the failure page and creates no connection', async () => {
  const started = await asMember(alice, 'POST', connectionPath('connect'))
  expect(started.status).toBe(200)
  const page = await app.request('/gateway-oauth/api/oauth/callback?code=forged&state=forged')
  expect(page.status).toBe(200)
  expect(await page.text()).toContain('{"state":"forged","connected":false}')
  expect(await asMember(alice, 'POST', connectionPath('refresh'))).toEqual({ status: 204, body: '' })
  await toolConnectionSyncsSettled()
  expect(await connectionRows()).toEqual([])
})

test('a consent link forwarded to another browser connects nothing there, and the browser that started it still completes it', async () => {
  const started = await asMember(alice, 'POST', connectionPath('connect'))
  expect(started.browserCookie).toMatch(/^spyria_consent_[0-9a-f]{32}=1$/)
  const colleagueCookie = `fake_mcp_user=colleague-${crypto.randomUUID().slice(0, 8)}`
  const forwarded = await consentThroughSpyria(started, colleagueCookie, '')
  expect(forwarded.page).toContain('"connected":false')
  const key = await virtualKeyOf(alice)
  expect((await sessionsOf(key.id)).filter(({ status }) => status === 'active')).toEqual([])

  expect((await consentThroughSpyria(started, aliceCookie)).page).toContain('"connected":true')
  expect((await sessionsOf(key.id)).map((session) => session.status)).toEqual(['active'])
})

test('a pending sign-in left behind does not block Connect, and Connect while signed in drops the token so no tool reaches the server', async () => {
  const callsBefore = fakeMcp.records.length
  expect((await asMember(alice, 'POST', connectionPath('connect'))).status).toBe(200)
  expect((await asMember(alice, 'POST', connectionPath('connect'))).status).toBe(200)
  expect(fakeMcp.records.slice(callsBefore)).toEqual([])
  await connectAlice(aliceCookie)
  const key = await virtualKeyOf(alice)
  expect((await sessionsOf(key.id)).map((session) => session.status)).toEqual(['active'])

  const callsBeforeReconnect = fakeMcp.records.length
  expect((await asMember(alice, 'POST', connectionPath('connect'))).status).toBe(200)
  expect((await sessionsOf(key.id)).map((session) => session.status)).toEqual(['pending'])
  expect(fakeMcp.records.slice(callsBeforeReconnect)).toEqual([])
})

test('a member acts only on their own key: unknown servers are refused, a member without an LLM key connects on a key that serves only tools, and Bob never touches Alice’s connection', async () => {
  await removeKeysOf(bob)
  expect(await asMember(alice, 'POST', '/api/tool-connections/Jira/connect')).toEqual({
    status: 400,
    body: JSON.stringify({
      error: 'tool_not_in_catalog',
      message: "Jira is not in this workspace's tools catalogue",
    }),
  })
  expect((await asMember(bob, 'POST', connectionPath('connect'))).status).toBe(200)
  const bobKey = await virtualKeyOf(bob)
  expect(bobKey.provider_configs ?? []).toEqual([])
  await connectAlice(aliceCookie)
  expect((await virtualKeyOf(alice)).id).not.toBe(bobKey.id)
  expect((await asMember(bob, 'POST', connectionPath('disconnect'))).status).toBe(204)
  expect(await asMember(bob, 'POST', connectionPath('refresh'))).toEqual({ status: 204, body: '' })
  await toolConnectionSyncsSettled()
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Connected' }])
  expect((await sessionsOf((await virtualKeyOf(alice)).id)).map((session) => session.status)).toEqual(['active'])
})

test('/mcp runs on the prompter’s key with Spyria’s attribution, lists only the gateway’s tools outside a turn but calls them only during one, Spyria’s own tools list on /mcp/spyria alone with a pointer to the spyria command, and both refuse another host’s token', async () => {
  await connectAlice(aliceCookie)
  const host = await fakeHost('Tools host')
  const otherHost = await fakeHost('Other tools host')
  const { chatId, token } = await runtimeTurn(host, alice)
  const callsBefore = fakeMcp.records.length

  const initialized = await mcpCall(
    host,
    token,
    rpcOf('initialize', { protocolVersion: '2025-06-18', capabilities: {} }),
  )
  expect(initialized.status).toBe(200)
  const listed = await mcpCall(host, token, rpcOf('tools/list'))
  const listedNames = listed.result.tools.map((tool: { name: string }) => tool.name)
  expect(listedNames).toContain('fake-whoami')
  expect(listedNames).not.toContain('open_page')
  const spyriaListed = await mcpCall(host, token, rpcOf('tools/list'), {}, undefined, '/mcp/spyria')
  expect(spyriaListed.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'open_page',
    'browser_snapshot',
    'browser_click',
    'browser_type',
    'browser_fill',
    'browser_press',
    'browser_run_javascript',
    'browser_wait',
    'browser_navigate',
    'browser_screenshot',
    'take_screenshot',
    'list_public_chats',
    'search_public_chats',
    'read_public_chat',
    'post_message',
  ])
  const spyriaInitialized = await mcpCall(
    host,
    token,
    rpcOf('initialize', { protocolVersion: '2025-06-18', capabilities: {} }),
    {},
    undefined,
    '/mcp/spyria',
  )
  expect(spyriaInitialized.result.instructions).toContain('run `spyria` to list them')
  expect((await mcpCall(otherHost, token, rpcOf('tools/list'), {}, undefined, '/mcp/spyria')).status).toBe(401)
  const duringTurn = await mcpCall(host, token, whoami)
  expect(textOf(duringTurn.result)).toBe(`you are ${aliceAccount}`)

  await database.$client`update chats set agent_turn_message_id = null, agent_turn_prompter_id = null where id = ${chatId}`
  expect((await mcpCall(host, token, rpcOf('tools/list'))).result.tools.length).toBeGreaterThan(0)
  const outsideTurn = await mcpCall(host, token, whoami)
  expect(outsideTurn).toMatchObject({ status: 200, result: { isError: true } })
  expect(textOf(outsideTurn.result)).toBe('This runtime has no active turn')
  expect(fakeMcp.records.slice(callsBefore).filter((record) => record.tool === 'whoami')).toEqual([
    { tool: 'whoami', user: aliceAccount },
  ])
  expect((await mcpCall(otherHost, token, whoami)).status).toBe(401)

  const ownerKey = await virtualKeyOf(alice)
  const mcpLogs = async () =>
    (
      await gateway.call<{ logs: { virtual_key_id: string; metadata: Record<string, string> | null }[] }>(
        '/api/mcp-logs?limit=100',
      )
    ).logs.filter((log) => log.metadata?.chat === chatId)
  await waitFor(async () => (await mcpLogs()).length >= 1)
  for (const log of await mcpLogs()) {
    expect(log.virtual_key_id).toBe(ownerKey.id)
    expect(log.metadata).toMatchObject({ chat: chatId, owner: alice, prompter: alice, workspace: acme })
  }
})

test('/mcp for a prompter without an LLM key runs the workspace tools on a key that serves only tools, and a call to a server they sign in to answers that the prompter needs to connect', async () => {
  await removeKeysOf(bob)
  const host = await fakeHost('Keyless tools host')
  const { token } = await runtimeTurn(host, bob, bob)
  const initialized = await mcpCall(
    host,
    token,
    rpcOf('initialize', { protocolVersion: '2025-06-18', capabilities: {} }),
  )
  expect(initialized.status).toBe(200)
  expect((await virtualKeyOf(bob)).provider_configs ?? []).toEqual([])
  const listed = await mcpCall(host, token, rpcOf('tools/list'))
  expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain(`${sharedToolServer}-lookup`)
  expect(textOf((await mcpCall(host, token, lookup)).result)).toBe('ran lookup')
  const called = await mcpCall(host, token, whoami)
  expect(called).toMatchObject({ status: 200, result: { isError: true } })
  expect(textOf(called.result)).toBe('Bob needs to connect fake')
})

test('a member signs in only to a finished, reviewed server of their workspace they may use a tool of, never to a shared-login one', async () => {
  expect(await asMember(alice, 'POST', `/api/tool-connections/${sharedToolServer}/connect`)).toMatchObject({
    status: 400,
  })
  expect(await asMember(alice, 'POST', '/api/tool-connections/CRM/connect')).toMatchObject({ status: 400 })
  const setMemberLevel = (level: string) =>
    asMember(alice, 'POST', '/api/workspace-connections/connection-fake/access', {
      roleId: 'member',
      level,
      toolChanges: {},
    })
  expect((await setMemberLevel('none')).status).toBe(200)
  try {
    expect(await asMember(bob, 'POST', connectionPath('connect'))).toMatchObject({ status: 400 })
  } finally {
    await setMemberLevel('write')
  }
  await database.$client`update workspace_connections set is_reviewed = false where id = 'connection-fake'`
  try {
    expect(await asMember(bob, 'POST', connectionPath('connect'))).toMatchObject({ status: 400 })
  } finally {
    await database.$client`update workspace_connections set is_reviewed = true where id = 'connection-fake'`
  }
  await database.$client`update workspace_connections set setup_id = 'setup-pending' where id = 'connection-fake'`
  try {
    expect(await asMember(bob, 'POST', connectionPath('connect'))).toMatchObject({ status: 400 })
  } finally {
    await database.$client`update workspace_connections set setup_id = null where id = 'connection-fake'`
  }
})

test('a server the prompter has not connected, or whose token was revoked, answers Spyria’s wording and flags the connection', async () => {
  const host = await fakeHost('Unconnected tools host')
  const { token } = await runtimeTurn(host, alice)
  await mcpCall(host, token, rpcOf('initialize', { protocolVersion: '2025-06-18', capabilities: {} }))
  const unconnected = await mcpCall(host, token, whoami)
  expect(unconnected).toMatchObject({ status: 200, result: { isError: true } })
  expect(textOf(unconnected.result)).toBe('Alice needs to connect fake')

  await connectAlice(aliceCookie)
  await fakeMcp.fetch(new Request(`http://fake-mcp/_admin/expire?user=${aliceAccount}`, { method: 'POST' }))
  const syncsBefore = await syncsRunFor(alice)
  const revoked = await mcpCall(host, token, whoami)
  expect(revoked).toMatchObject({ status: 200, result: { isError: true } })
  expect(textOf(revoked.result)).toBe('Alice needs to reconnect fake')
  await toolConnectionSyncsSettled()
  expect(await syncsRunFor(alice)).toBeGreaterThan(syncsBefore)
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Needs reconnection' }])
  for (const answer of [unconnected, revoked]) {
    expect(answer.body).not.toContain('flow=')
    expect(answer.body).not.toContain('vk_')
  }
})

test('checking the connections, as the profile does when it opens, follows the gateway: a row without a session goes, an active session gets its row, and a token revoked at the provider reads Needs reconnection without any chat call', async () => {
  const check = async () => {
    const answer = await checkAlice()
    await toolConnectionSyncsSettled()
    return answer
  }
  const slackRows = () =>
    database.$client`select 1 from tool_connections where user_id = ${alice} and connection_id = 'connection-Slack'`
  await connectAlice(aliceCookie)
  await database.$client`
    insert into tool_connections (workspace_id, user_id, connection_id, status)
    values (${acme}, ${alice}, 'connection-Slack', 'Connected')`
  expect((await check()).status).toBe(204)
  expect((await slackRows()).length).toBe(0)
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Connected' }])

  await database.$client`delete from tool_connections where user_id = ${alice}`
  expect((await check()).status).toBe(204)
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Connected' }])

  await fakeMcp.fetch(new Request(`http://fake-mcp/_admin/expire?user=${aliceAccount}`, { method: 'POST' }))
  expect((await check()).status).toBe(204)
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Needs reconnection' }])
  expect(await asMember(bob, 'POST', '/api/tool-connections/check')).toMatchObject({ status: 204 })
  await toolConnectionSyncsSettled()
  expect(await connectionRows()).toEqual([{ user_id: alice, tool: 'fake', status: 'Needs reconnection' }])
})

test('session headers pass through, the gateway’s list passes through whether it answers in JSON or as an event stream and is empty while the gateway is down, gateway failures become error results instead of 5xx, model calls carry an empty include-clients header and guest calls their server only', async () => {
  const seen: { path: string; headers: Record<string, string> }[] = []
  const readOnlyLookup = { name: `${sharedToolServer}-lookup`, annotations: { readOnlyHint: true } }
  let gatewayAnswer = 200
  let isEventStream = false
  const stubGateway = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      seen.push({ path: url.pathname, headers: Object.fromEntries(request.headers) })
      if (gatewayAnswer !== 200) return new Response('down', { status: gatewayAnswer })
      const answer = { jsonrpc: '2.0', id: 7, result: { tools: [readOnlyLookup] } }
      if (isEventStream)
        return new Response(`event: message\ndata: ${JSON.stringify(answer)}\n\n`, {
          headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'gateway-session' },
        })
      return Response.json(answer, { headers: { 'mcp-session-id': 'gateway-session' } })
    },
  })
  const listedNamesOf = async (host: FakeHost, token: string) =>
    (await mcpCall(host, token, rpcOf('tools/list'))).result?.tools?.map((tool: { name: string }) => tool.name)
  let gatewayUrl = stubGateway.url.origin
  const rateLimiter = createRateLimiter(testAuthSettings.rateLimits)
  const runtimeHosts = createRuntimeHostGateway({
    secretsKeyring: testSecretsKeyring,
    databases: () => [database],
    relayModelCall: createModelCallRelay({
      llmGateway,
      gatewayUrlOf: () => gatewayUrl,
      agentBridge: () => agentBridge,
      limit: rateLimiter,
    }),
  })
  const agentBridge = createAgentBridge({ sandboxProvider: runtimeHosts.sandboxProvider, llm: fakeAgentLlm })
  const stubbedApp = createApp({ database, ...testAuthSettings, rateLimiter, llmGateway, runtimeHosts, agentBridge })
  const server = Bun.serve({ port: 0, fetch: stubbedApp.fetch, websocket })
  const hosts = createFakeHosts({ port: Number(server.port), database })
  try {
    const host = await hosts.fakeHost('Stubbed gateway host')
    const { chatId, token } = await runtimeTurn(host, alice)
    const ownerKey = await virtualKeyOf(alice)
    const listed = await mcpCall(host, token, rpcOf('tools/list'), {
      'mcp-session-id': 'agent-session',
      'mcp-protocol-version': '2025-06-18',
      'x-bf-vk': 'sk-bf-not-mine',
      'x-api-key': 'stolen',
    })
    expect(listed.status).toBe(200)
    const forwarded = seen.findLast((request) => request.path === '/mcp')?.headers ?? {}
    expect(forwarded).toMatchObject({
      'mcp-session-id': 'agent-session',
      'mcp-protocol-version': '2025-06-18',
      authorization: `Bearer ${ownerKey.value}`,
      'x-bf-dim-owner': alice,
    })
    expect(Object.keys(forwarded).filter((name) => /x-bf-vk|x-api-key/.test(name))).toEqual([])
    expect(host.receivedFrames.join('\n')).toContain('gateway-session')
    expect(host.receivedFrames.join('\n')).not.toContain(ownerKey.value)
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual([readOnlyLookup.name])
    isEventStream = true
    const streamed = await host.modelCall({
      path: '/mcp',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: rpcOf('tools/list'),
    })
    expect(streamed.body).toContain(
      `data: {"jsonrpc":"2.0","id":7,"result":{"tools":[${JSON.stringify(readOnlyLookup)}]}}`,
    )
    isEventStream = false

    gatewayAnswer = 503
    expect(await listedNamesOf(host, token)).toEqual([])
    const failed = await mcpCall(host, token, whoami)
    expect(failed).toMatchObject({ status: 200, result: { isError: true } })
    expect(textOf(failed.result)).toBe('The tool gateway is unreachable, try again shortly')
    gatewayUrl = 'http://127.0.0.1:9'
    expect(await listedNamesOf(host, token)).toEqual([])
    const unreachable = await mcpCall(host, token, whoami)
    expect(unreachable).toMatchObject({ status: 200, result: { isError: true } })
    expect(textOf(unreachable.result)).toBe('The tool gateway is unreachable, try again shortly')

    gatewayAnswer = 200
    gatewayUrl = stubGateway.url.origin
    await host.modelCall({
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mistral/codestral-latest', messages: [] }),
    })
    const modelCall = seen.findLast((request) => request.path === '/v1/chat/completions')
    expect(modelCall?.headers['x-bf-mcp-include-clients']).toBe('')

    await addLlmKey(bob, 'Mistral')
    await promptedBy(chatId, bob)
    await mcpCall(host, token, lookup)
    expect(seen.findLast((request) => request.path === '/mcp')?.headers['x-bf-mcp-include-clients']).toBe(
      sharedToolServer,
    )
  } finally {
    await hosts.disconnectFakeHosts()
    void server.stop(true)
    void stubGateway.stop(true)
    await removeKeysOf(bob)
  }
})

test('no OAuth token, client secret or virtual key reaches Spyria tables, logs or frames to hosts', async () => {
  const consoleCalls = captureConsole()
  let frames = ''
  try {
    await connectAlice(aliceCookie)
    const host = await fakeHost('Secrets host')
    const { token } = await runtimeTurn(host, alice)
    expect(textOf((await mcpCall(host, token, whoami)).result)).toBe(`you are ${aliceAccount}`)
    frames = host.receivedFrames.join('\n')
  } finally {
    consoleCalls.restore()
  }
  const stored = await everyStoredText(database)
  const logged = consoleCalls.logged()
  const secrets = [...fakeMcp.secrets(), (await virtualKeyOf(alice)).value]
  expect(secrets.length).toBeGreaterThan(2)
  for (const secret of secrets) {
    expect(stored).not.toContain(secret)
    expect(logged).not.toContain(secret)
    expect(frames).not.toContain(secret)
  }
})
