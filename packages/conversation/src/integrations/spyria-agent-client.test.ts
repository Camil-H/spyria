import { expect, test } from 'bun:test'
import type { HarnessId } from '@spyria/kernel'
import { type AgentConversation, AgentStartFailure } from '../contracts/agent.ts'
import { defaultResumeAfterMilliseconds, delegateTimeoutSeconds } from '../domain/delegation.ts'
import { piModelOf } from '../domain/session-routing.ts'
import { spyriaToolTimeoutSeconds, toolApprovalWindowMilliseconds } from '../domain/tool-calls.ts'
import { attachmentPieceBytes, createSpyriaAgentClient, piCommandOf } from './spyria-agent-client.ts'

const requests: { method: string; path: string; body?: string }[] = []
const socketPaths: string[] = []
const endpoint: AgentConversation = {
  apiKey: 'session-key',
  conversationId: 'conversation-1',
  transport: {
    gatewayUrl: 'http://spyria-gateway-relay:4000/v1',
    fetch: async (request) => {
      requests.push(request)
      return { status: 201, body: JSON.stringify({ id: 'conversation-1' }) }
    },
    openSocket: (path) => {
      socketPaths.push(path)
      return { send: () => {}, close: () => {} }
    },
    startBrowser: async () => {},
    stopBrowser: async () => {},
    openBrowser: () => ({ send: () => {}, close: () => {} }),
    openBrowserFile: () => ({ send: () => {}, close: () => {} }),
  },
}
const toolsSecretsOf = (token: string) => ({ SPYRIA_MCP_TOKEN: { kind: 'StaticSecret', value: token } })
const createdBodyOf = async (harness: HarnessId, adapterModel?: string) => {
  requests.length = 0
  await createSpyriaAgentClient().createConversation(endpoint, 'runtime-token', { harness, adapterModel })
  return JSON.parse(requests[0]?.body ?? '{}')
}

test('a subscription session launches Claude Code without the relay, a model or an LLM credential, with only the tools token as a secret and the tools address in its environment, and keeps Spyria tools and the catalogue as two servers', async () => {
  const created = await createdBodyOf('claude-code')
  const command: string[] = created.agent.acp_command
  expect(command.at(-1)).toEndWith('exec claude-agent-acp')
  expect(command).toEqual(
    expect.arrayContaining(['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', 'CLAUDE_CODE_MAX_RETRIES=0']),
  )
  expect(created.secrets).toEqual(toolsSecretsOf('runtime-token'))
  const toolServer = (path: string) => ({
    url: `http://spyria-gateway-relay:4000${path}`,
    transport: 'http',
    headers: { Authorization: 'Bearer runtime-token' },
  })
  expect(created.agent.mcp_config).toEqual({ spyria: toolServer('/mcp/spyria'), tools: toolServer('/mcp') })
  expect(JSON.stringify(created)).not.toMatch(/ANTHROPIC_BASE_URL|ANTHROPIC_MODEL|ANTHROPIC_API_KEY/)
})

test('Pi summarizes on its compaction model through its provider, starts at the routed thinking level and takes test compaction budgets', async () => {
  const anthropicCompaction = { ...piLaunch, compactionModel: 'anthropic/claude-haiku-5-5' }
  const command = piCommandOf('http://spyria-gateway-relay:4000/v1', anthropicCompaction, { sub: false })
  expect(command).toContain('SPYRIA_COMPACTION_MODEL=spyria-anthropic/anthropic/claude-haiku-5-5')
  const { created, envOf } = await createdPiOf(undefined, { effort: 'high' })
  expect(created.agent.acp_thought_level).toBe('high')
  expect((await createdPiOf(undefined, { effort: 'high', adapterModel: undefined })).created.agent).not.toHaveProperty(
    'acp_thought_level',
  )
  expect(JSON.parse(envOf('SPYRIA_PI_SETTINGS') ?? '')).not.toHaveProperty('compaction')
  const budgets = { reserveTokens: 3999, keepRecentTokens: 1 }
  const tested = piCommandOf(
    'http://spyria-gateway-relay:4000/v1',
    { ...piLaunch, compaction: budgets },
    { sub: false },
  )
  const settings = tested.find((part) => part.startsWith('SPYRIA_PI_SETTINGS='))?.slice('SPYRIA_PI_SETTINGS='.length)
  expect(JSON.parse(settings ?? '')).toMatchObject({
    extensions: ['/usr/local/lib/spyria/pi/spyria-compaction.ts', '/usr/local/lib/spyria/pi/spyria-tools.ts'],
    compaction: budgets,
  })
})

test('a model switch carries the thinking level only when one is given', async () => {
  requests.length = 0
  const conversation = { ...endpoint, conversationId: 'conversation-1' }
  await createSpyriaAgentClient().switchModel(conversation, 'spyria/openai/gpt-6.1-sol', 'high')
  await createSpyriaAgentClient().switchModel(conversation, 'spyria/mistral/mistral-small-latest')
  expect(requests.map(({ body }) => body)).toEqual([
    '{"model":"spyria/openai/gpt-6.1-sol","thoughtLevel":"high"}',
    '{"model":"spyria/mistral/mistral-small-latest"}',
  ])
})

test('a model picked for a subscription session is sent as acp_model, still without the relay or an LLM credential, and switched in place', async () => {
  const created = await createdBodyOf('claude-code', 'sonnet')
  expect(created.agent.acp_model).toBe('sonnet')
  expect(created.secrets).toEqual(toolsSecretsOf('runtime-token'))
  expect(JSON.stringify(created)).not.toMatch(/ANTHROPIC_BASE_URL|ANTHROPIC_MODEL|ANTHROPIC_API_KEY|base_url/)
  expect((await createdBodyOf('claude-code')).agent).not.toHaveProperty('acp_model')
  requests.length = 0
  await createSpyriaAgentClient().switchModel({ ...endpoint, conversationId: 'conversation-1' }, 'haiku')
  expect(requests).toMatchObject([
    { path: '/api/conversations/conversation-1/switch_acp_model', body: '{"model":"haiku"}' },
  ])
})

test('a Codex subscription session writes its config atomically and launches without a relay, a provider, a model or an LLM credential', async () => {
  const created = await createdBodyOf('codex')
  const command: string[] = created.agent.acp_command
  const config = command.find((part) => part.startsWith('SPYRIA_CODEX_CONFIG=')) ?? ''
  expect(config).toContain('forced_login_method = "chatgpt"')
  expect(config).toMatch(/\[analytics\]\nenabled = false/)
  expect(config).toMatch(/\[feedback\]\nenabled = false/)
  const script = command.at(-1) ?? ''
  const temporary = '"$HOME/.codex/config.toml.$$"'
  expect(script).toContain(`> ${temporary}; mv ${temporary} "$HOME/.codex/config.toml"`)
  expect(script).toEndWith('exec codex-acp')
  expect(created.secrets).toEqual(toolsSecretsOf('runtime-token'))
  expect(command.slice(0, 2)).toEqual(['env', 'SPYRIA_TOOLS_URL=http://spyria-gateway-relay:4000/mcp'])
  expect(created.agent.mcp_config).toEqual({
    spyria: expect.objectContaining({ headers: { Authorization: 'Bearer runtime-token' } }),
    tools: expect.objectContaining({ headers: { Authorization: 'Bearer runtime-token' } }),
  })
  expect(JSON.stringify(created)).not.toMatch(
    /OPENAI_API_KEY|CODEX_API_KEY|OPENAI_BASE_URL|"CODEX_CONFIG=|MODEL_PROVIDER|base_url|model/,
  )
})

test('a spyria-agent session sends the bare ACP launch with its resume id, and resumes its socket after the last stored seq of that conversation only', async () => {
  const server = createSpyriaAgentClient()
  await server.createConversation(endpoint, 'runtime-token', {
    harness: 'claude-code',
    resumeSessionId: 'session-1',
  })
  const { id, agent, secrets } = JSON.parse(requests.at(-1)?.body ?? '{}')
  expect(id).toBe('conversation-1')
  expect(agent).toMatchObject({ acp_resume_session_id: 'session-1' })
  expect(agent).not.toHaveProperty('kind')
  expect(agent).not.toHaveProperty('acp_server')
  expect(secrets).toEqual(toolsSecretsOf('runtime-token'))

  const conversation = { ...endpoint, conversationId: 'conversation-1' }
  const listener = { onEvent: () => {}, onClose: () => {} }
  const timestamp = '2026-10-12T17:56:00.000Z'
  socketPaths.length = 0
  server.openEvents(conversation, { id: 'conversation-1:7', seq: 7, timestamp }, listener)
  server.openEvents(conversation, { id: 'conversation-0:9', seq: 9, timestamp }, listener)
  server.openEvents(conversation, null, listener)
  expect(socketPaths).toEqual([
    '/sockets/events/conversation-1?after=7',
    '/sockets/events/conversation-1?after=0',
    '/sockets/events/conversation-1?after=0',
  ])
})

test('a spyria-agent conversation that failed to start is deleted and reported with the adapter message', async () => {
  requests.length = 0
  const failed: AgentConversation = {
    ...endpoint,
    conversationId: 'conversation-9',
    transport: {
      ...endpoint.transport,
      fetch: async (request) => {
        requests.push(request)
        return {
          status: 201,
          body: JSON.stringify({ id: 'conversation-9', execution_status: 'error', error: 'Authentication required' }),
        }
      },
    },
  }
  await expect(
    createSpyriaAgentClient().createConversation(failed, 'runtime-token', { harness: 'claude-code' }),
  ).rejects.toEqual(new AgentStartFailure('Authentication required'))
  expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
    'POST /api/conversations',
    'DELETE /api/conversations/conversation-9',
  ])
})

const piLaunch = {
  models: [
    {
      id: 'anthropic/claude-sonnet-5-5',
      name: 'Sonnet 5.5',
      reasoning: true,
      readsImages: true,
      contextWindow: 200000,
    },
    { id: 'openai/gpt-6.1-sol', name: 'GPT-6.1-Sol', reasoning: true, readsImages: true, contextWindow: 1050000 },
    { id: 'mistral/mistral-small-latest', name: 'Mistral Small', reasoning: false, readsImages: false },
  ],
  compactionModel: 'mistral/mistral-small-latest',
}
const createdPiOf = async (sub?: { parentConversationId: string }, llm = {}) => {
  requests.length = 0
  await createSpyriaAgentClient().createConversation(
    endpoint,
    'runtime-llm-token',
    { pi: piLaunch, adapterModel: 'spyria-anthropic/anthropic/claude-sonnet-5-5', ...llm },
    sub,
  )
  const created = JSON.parse(requests[0]?.body ?? '{}')
  const command: string[] = created.agent.acp_command
  const envOf = (name: string) => command.find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1)
  const filesOf = (name: string) => JSON.parse(envOf(name) ?? '{}')
  return { created, command, envOf, models: filesOf('SPYRIA_PI_MODELS'), mcp: filesOf('SPYRIA_PI_MCP') }
}

test("a Pi launch passes the tokens only as secrets, runs offline, keeps its Anthropic prompt cache for an hour, writes its files atomically and execs Pi's RPC mode last", async () => {
  const { created, command, envOf } = await createdPiOf()
  expect(created.secrets).toEqual({
    SPYRIA_LLM_TOKEN: { kind: 'StaticSecret', value: 'runtime-llm-token' },
    ...toolsSecretsOf('runtime-llm-token'),
  })
  expect(created.agent.acp_model).toBe('spyria-anthropic/anthropic/claude-sonnet-5-5')
  expect(created.agent.adapter).toBe('pi-rpc')
  expect(created.agent).not.toHaveProperty('mcp_config')
  expect(JSON.stringify(command)).not.toContain('runtime-llm-token')
  expect(command.slice(0, 5)).toEqual([
    'env',
    'PI_OFFLINE=1',
    'PI_SKIP_VERSION_CHECK=1',
    'PI_TELEMETRY=0',
    'PI_CACHE_RETENTION=long',
  ])
  expect(envOf('SPYRIA_COMPACTION_MODEL')).toBe('spyria/mistral/mistral-small-latest')
  expect(JSON.parse(envOf('SPYRIA_PI_SETTINGS') ?? '')).toEqual({
    quietStartup: true,
    enableInstallTelemetry: false,
    retry: { enabled: false },
    extensions: ['/usr/local/lib/spyria/pi/spyria-compaction.ts', '/usr/local/lib/spyria/pi/spyria-tools.ts'],
    skills: ['/usr/local/lib/spyria/skills'],
  })
  const script = command.at(-1) ?? ''
  expect(command.slice(-3, -1)).toEqual(['sh', '-c'])
  expect(script).toContain('export PI_CODING_AGENT_DIR="$HOME/.pi/agent"')
  for (const file of ['models.json', 'settings.json', 'mcp.json'])
    expect(script).toContain(`write ${file} "$SPYRIA_PI_`)
  expect(script).toContain(
    '> "$PI_CODING_AGENT_DIR/$1.tmp"; mv "$PI_CODING_AGENT_DIR/$1.tmp" "$PI_CODING_AGENT_DIR/$1"',
  )
  expect(script.split('\n').at(-1)).toBe('exec pi --mode rpc --no-themes')
})

test('Pi lists Anthropic models on the Anthropic route without /v1 and the others on the chat route, with names, reasoning, the inputs they read and context windows, the others without the long cache', async () => {
  const { models } = await createdPiOf()
  expect(models).toEqual({
    providers: {
      spyria: {
        baseUrl: 'http://spyria-gateway-relay:4000/v1',
        api: 'openai-completions',
        apiKey: `\${SPYRIA_LLM_TOKEN}`,
        models: [
          {
            id: 'openai/gpt-6.1-sol',
            name: 'GPT-6.1-Sol',
            reasoning: true,
            input: ['text', 'image'],
            contextWindow: 1050000,
            compat: { supportsLongCacheRetention: false },
          },
          {
            id: 'mistral/mistral-small-latest',
            name: 'Mistral Small',
            reasoning: false,
            input: ['text'],
            compat: { supportsLongCacheRetention: false, supportsDeveloperRole: false },
          },
        ],
      },
      'spyria-anthropic': {
        baseUrl: 'http://spyria-gateway-relay:4000',
        api: 'anthropic-messages',
        apiKey: `\${SPYRIA_LLM_TOKEN}`,
        models: [
          {
            id: 'anthropic/claude-sonnet-5-5',
            name: 'Sonnet 5.5',
            reasoning: true,
            input: ['text', 'image'],
            contextWindow: 200000,
            thinkingLevelMap: { off: null },
            compat: { forceAdaptiveThinking: true, supportsTemperature: false },
          },
        ],
      },
    },
  })
})

test.each([
  'openrouter/anthropic/claude-sonnet-5.5',
  'gemini/gemini-flash-latest',
  'xai/grok-4.3',
  'deepseek/deepseek-v4-flash',
  'zai/glm-4.7',
  'meta/muse-spark-1.3',
])('Pi reaches %s on the chat route with its full gateway id', (id) => {
  expect(piModelOf(id)).toBe(`spyria/${id}`)
  const command = piCommandOf(
    'http://spyria-gateway-relay:4000/v1',
    { models: [{ id, name: id, reasoning: true, readsImages: false }], compactionModel: id },
    { sub: false },
  )
  const models = JSON.parse(
    command.find((part) => part.startsWith('SPYRIA_PI_MODELS='))?.slice('SPYRIA_PI_MODELS='.length) ?? '{}',
  )
  expect(models.providers).toEqual({
    spyria: expect.objectContaining({
      api: 'openai-completions',
      models: [
        {
          id,
          name: id,
          reasoning: true,
          input: ['text'],
          compat: { supportsLongCacheRetention: false, supportsDeveloperRole: false },
        },
      ],
    }),
  })
  expect(command).toContain(`SPYRIA_COMPACTION_MODEL=spyria/${id}`)
})

test('Pi keeps thinking budgets and thinking off for a Claude model older than adaptive thinking', () => {
  const id = 'anthropic/claude-haiku-4-5'
  const command = piCommandOf(
    'http://spyria-gateway-relay:4000/v1',
    { models: [{ id, name: id, reasoning: true, readsImages: false }], compactionModel: id },
    { sub: false },
  )
  const models = JSON.parse(
    command.find((part) => part.startsWith('SPYRIA_PI_MODELS='))?.slice('SPYRIA_PI_MODELS='.length) ?? '{}',
  )
  expect(models.providers['spyria-anthropic'].models).toEqual([{ id, name: id, reasoning: true, input: ['text'] }])
})

test('a parent Pi reaches Spyria tools, web search and the router directly and the catalogue from codemode scripts, with its LLM token; a sub reaches all but the router with its own token from its own directory, on the default 5-minute cache', async () => {
  const parent = await createdPiOf()
  const toolServer = (path: string) => ({
    url: `http://spyria-gateway-relay:4000${path}`,
    headers: { Authorization: `Bearer \${SPYRIA_MCP_TOKEN}` },
    exposure: 'direct',
  })
  const catalogue = {
    ...toolServer('/mcp'),
    exposure: 'codemode',
    description: 'The services this workspace connected; reach their tools from codemode scripts',
    timeout: spyriaToolTimeoutSeconds,
  }
  expect(parent.mcp).toEqual({
    mcpServers: {
      spyria: { ...toolServer('/mcp/spyria'), timeout: spyriaToolTimeoutSeconds },
      tools: catalogue,
      web: { ...toolServer('/mcp/web'), timeout: 120 },
      router: { ...toolServer('/mcp/router'), timeout: delegateTimeoutSeconds },
    },
  })
  const sub = await createdPiOf({ parentConversationId: 'conversation-1' })
  expect(sub.mcp).toEqual({
    mcpServers: {
      spyria: { ...toolServer('/mcp/spyria'), timeout: spyriaToolTimeoutSeconds },
      tools: catalogue,
      web: { ...toolServer('/mcp/web'), timeout: 120 },
    },
  })
  expect(sub.created.secrets).toEqual({
    SPYRIA_LLM_TOKEN: { kind: 'StaticSecret', value: 'runtime-llm-token' },
    ...toolsSecretsOf('runtime-llm-token'),
  })
  expect(JSON.stringify(sub.command)).not.toMatch(/runtime-llm-token/)
  expect(sub.command.at(-1)).toContain('export PI_CODING_AGENT_DIR="$HOME/.pi/sub"')
  expect(sub.command).not.toContain('PI_CACHE_RETENTION=long')
  expect(piCommandOf('http://spyria-gateway-relay:4000/v1', piLaunch, { sub: true })).toEqual(sub.command)
})

test('a parent Pi in a dev chat also reaches the GitHub tools, waiting past their approval window; a sub never does', () => {
  const mcpOf = (command: string[]) =>
    JSON.parse(command.find((part) => part.startsWith('SPYRIA_PI_MCP='))?.slice('SPYRIA_PI_MCP='.length) ?? '{}')
      .mcpServers
  const gateway = 'http://spyria-gateway-relay:4000/v1'
  expect(mcpOf(piCommandOf(gateway, piLaunch, { sub: false, hasRepository: true })).github).toEqual({
    url: 'http://spyria-gateway-relay:4000/mcp/github',
    headers: { Authorization: `Bearer \${SPYRIA_MCP_TOKEN}` },
    exposure: 'direct',
    timeout: 330,
  })
  expect(Object.keys(mcpOf(piCommandOf(gateway, piLaunch, { sub: true, hasRepository: true })))).toEqual([
    'spyria',
    'tools',
    'web',
  ])
  expect(Object.keys(mcpOf(piCommandOf(gateway, piLaunch, { sub: false })))).toEqual([
    'spyria',
    'tools',
    'web',
    'router',
  ])
})

test('the router answers a running delegation well before Pi gives up on the delegate call', () => {
  const piDefaultMcpTimeoutMilliseconds = 60_000
  expect(delegateTimeoutSeconds * 1000).toBeGreaterThan(piDefaultMcpTimeoutMilliseconds)
  expect(defaultResumeAfterMilliseconds).toBeLessThan(piDefaultMcpTimeoutMilliseconds)
})

test('a tool call waiting for the owner’s approval is decided before Pi gives up on it', () => {
  expect(spyriaToolTimeoutSeconds * 1000).toBeGreaterThan(toolApprovalWindowMilliseconds)
  expect(delegateTimeoutSeconds).toBe(120)
})

test('an attachment up to one piece is saved in one request, and a larger one in pieces that follow each other, the runtime naming its path after the last', async () => {
  const saved: { path: string; body: Record<string, unknown> }[] = []
  const savingEndpoint: AgentConversation = {
    ...endpoint,
    transport: {
      ...endpoint.transport,
      fetch: async ({ path, body }) => {
        const parsed = JSON.parse(body ?? '{}')
        saved.push({ path, body: parsed })
        return { status: 200, body: JSON.stringify(parsed.isLast === false ? { received: 1 } : { path: '/saved' }) }
      },
    },
  }
  const client = createSpyriaAgentClient()
  const small = new Uint8Array(attachmentPieceBytes).fill(1)
  expect(await client.saveAttachment(savingEndpoint, { id: 'a1', name: 'small.png', content: small })).toBe('/saved')
  expect(saved.map(({ path }) => path)).toEqual(['/api/conversations/conversation-1/attachments'])
  expect(saved[0]?.body).toEqual({
    id: 'a1',
    name: 'small.png',
    content: Buffer.from(small).toString('base64'),
    isUpload: true,
  })

  saved.length = 0
  const large = new Uint8Array(2 * attachmentPieceBytes + 3).map((_, index) => index % 251)
  const replaces = 'brand/layers.psd'
  expect(await client.saveAttachment(savingEndpoint, { id: 'a2', name: 'layers.psd', content: large, replaces })).toBe(
    '/saved',
  )
  expect(saved.map(({ path }) => path)).toEqual(Array(3).fill('/api/conversations/conversation-1/attachment_pieces'))
  expect(saved.map(({ body: { offset, isLast } }) => ({ offset, isLast }))).toEqual([
    { offset: 0, isLast: false },
    { offset: attachmentPieceBytes, isLast: false },
    { offset: 2 * attachmentPieceBytes, isLast: true },
  ])
  expect(saved.every(({ body }) => body.id === 'a2' && body.replaces === replaces && !('isUpload' in body))).toBe(true)
  expect(Buffer.concat(saved.map(({ body }) => Buffer.from(String(body.content), 'base64')))).toEqual(
    Buffer.from(large),
  )
})
