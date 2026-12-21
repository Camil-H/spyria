import { afterAll, expect, test } from 'bun:test'
import { Secret } from '../domain/secret.ts'
import { createLlmGateway, reasonOf } from './bifrost-gateway.ts'

const answered: Record<string, object> = {
  '/api/mcp/clients': { clients: [] },
  '/api/governance/virtual-keys/key-1': { virtual_key: { id: 'key-1', value: 'sk-bf-1' } },
}
const gatewayServer = Bun.serve({
  port: 0,
  fetch: (request) => {
    const { pathname, origin } = new URL(request.url)
    if (pathname === '/api/mcp/client') return Response.json({ authorize_url: `${origin}/authorize` })
    return answered[pathname] ? Response.json(answered[pathname]) : new Promise<Response>(() => {})
  },
})
afterAll(() => gatewayServer.stop(true))
const gateway = createLlmGateway({
  url: `http://localhost:${gatewayServer.port}`,
  adminUser: 'admin',
  adminPassword: 'secret',
  timeoutMilliseconds: 100,
})
const timedOut = { name: 'TimeoutError' }

test('admin requests, the OAuth fetches and the consent call give up after the timeout', async () => {
  const startedAt = Date.now()
  await Promise.all([
    expect(gateway.removeToolSession('session-1')).rejects.toMatchObject(timedOut),
    expect(gateway.finishToolConsent('?state=1')).rejects.toMatchObject(timedOut),
    expect(gateway.finishMemberToolServer('docs', 'setup-1')).rejects.toMatchObject(timedOut),
    expect(gateway.startToolConsent('key-1', { id: 'docs', name: 'docs', tools: ['search'] })).rejects.toMatchObject(
      timedOut,
    ),
  ])
  expect(Date.now() - startedAt).toBeLessThan(2_000)
})

test.each([
  ['openrouter', { provider: 'openrouter', keys: [] }],
  [
    'zai',
    {
      provider: 'zai',
      keys: [],
      network_config: { base_url: 'https://api.z.ai/api/paas/v4' },
      custom_provider_config: {
        base_provider_type: 'openai',
        request_path_overrides: {
          chat_completion: '/chat/completions',
          chat_completion_stream: '/chat/completions',
          list_models: '/models',
        },
      },
    },
  ],
  [
    'meta',
    {
      provider: 'meta',
      keys: [],
      network_config: { base_url: 'https://api.meta.ai/v1' },
      custom_provider_config: {
        base_provider_type: 'openai',
        request_path_overrides: {
          chat_completion: '/chat/completions',
          chat_completion_stream: '/chat/completions',
          list_models: '/models',
        },
      },
    },
  ],
])(
  'the first %s key creates its provider on the gateway, Z.ai and Meta as OpenAI-compatible custom providers',
  async (provider, created) => {
    const createdProviders: object[] = []
    const providerServer = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const { pathname } = new URL(request.url)
        if (pathname === '/api/providers') createdProviders.push(await request.json())
        if (pathname.endsWith('/keys') && createdProviders.length === 0) return new Response('', { status: 404 })
        return Response.json(pathname.endsWith('/keys') ? { id: 'key-1' } : { models: [] })
      },
    })
    const providerGateway = createLlmGateway({
      url: `http://localhost:${providerServer.port}`,
      adminUser: 'admin',
      adminPassword: 'secret',
    })
    try {
      expect(await providerGateway.addProviderKey({ provider, name: 'cred_1', secret: new Secret('sk-1234') })).toEqual(
        {
          provider,
          id: 'key-1',
        },
      )
      expect(createdProviders).toEqual([created])
    } finally {
      providerServer.stop(true)
    }
  },
)

test('the tool server list is read once per short window, and again after a server is set up or the window ends', async () => {
  const listings: number[] = []
  const toolServerListMilliseconds = 200
  const clientServer = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      if (pathname === '/api/mcp/clients') listings.push(Date.now())
      if (pathname === '/api/mcp/client')
        return Response.json({ oauth_config_id: 'setup-1', authorize_url: 'https://docs.test/authorize' })
      return Response.json(pathname === '/api/mcp/clients' ? { clients: [] } : {})
    },
  })
  const listingGateway = createLlmGateway({
    url: `http://localhost:${clientServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
    toolServerListMilliseconds,
  })
  try {
    await Promise.all([listingGateway.toolServers(), listingGateway.toolServers()])
    await listingGateway.toolServers()
    expect(listings).toHaveLength(1)
    await listingGateway.startMemberToolServer({ name: 'docs', url: 'http://docs.test/mcp' })
    await listingGateway.toolServers()
    expect(listings).toHaveLength(2)
    await listingGateway.toolServers()
    expect(listings).toHaveLength(2)
    await Bun.sleep(toolServerListMilliseconds + 50)
    await listingGateway.toolServers()
    expect(listings).toHaveLength(3)
  } finally {
    clientServer.stop(true)
  }
})

test('the tool server list reads every page the gateway answers, so a server past the first page is not lost', async () => {
  const clients = Array.from({ length: 5 }, (_, index) => ({
    config: { client_id: `c${index}`, name: `server_${index}` },
  }))
  const pageSize = 2
  const listings: string[] = []
  const pagedServer = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname, searchParams } = new URL(request.url)
      if (pathname !== '/api/mcp/clients') return Response.json({})
      listings.push(searchParams.get('offset') ?? '')
      const offset = Number(searchParams.get('offset') ?? 0)
      const page = clients.slice(offset, offset + Math.min(pageSize, Number(searchParams.get('limit') ?? pageSize)))
      return Response.json({ clients: page, count: page.length, limit: pageSize, offset, total_count: clients.length })
    },
  })
  const pagedGateway = createLlmGateway({
    url: `http://localhost:${pagedServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    expect((await pagedGateway.toolServers()).map(({ name }) => name)).toEqual(clients.map(({ config }) => config.name))
    expect(listings).toEqual(['0', '2', '4'])
  } finally {
    pagedServer.stop(true)
  }
})

test('an admin read answering 503 once is retried; a 400 and a failing creation are not', async () => {
  const requests: string[] = []
  const flakyServer = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url)
      requests.push(`${request.method} ${pathname}`)
      if (pathname === '/api/governance/virtual-keys/refused') return new Response('', { status: 400 })
      if (request.method === 'POST') return new Response('', { status: 503 })
      const isFirst = requests.filter((sent) => sent === `GET ${pathname}`).length === 1
      return isFirst
        ? new Response('', { status: 503 })
        : Response.json({ virtual_key: { id: 'flaky', value: 'sk-bf-flaky' } })
    },
  })
  const flakyGateway = createLlmGateway({
    url: `http://localhost:${flakyServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    expect(await flakyGateway.virtualKeyValue('flaky')).toBe('sk-bf-flaky')
    await expect(flakyGateway.virtualKeyValue('refused')).rejects.toThrow('with 400')
    await expect(
      flakyGateway.saveVirtualKey({ id: undefined, name: 'vk_member_acme_alice', keys: [] }),
    ).rejects.toThrow('with 503')
    expect(requests).toEqual([
      'GET /api/governance/virtual-keys/flaky',
      'GET /api/governance/virtual-keys/flaky',
      'GET /api/governance/virtual-keys/refused',
      'GET /api/governance/virtual-keys',
      'GET /api/governance/virtual-keys',
      'POST /api/governance/virtual-keys',
    ])
  } finally {
    flakyServer.stop(true)
  }
})

test('a model reads images only when its gateway parameters say it supports vision; the answer is kept, and a model the gateway does not know or cannot look up reads none', async () => {
  const lookedUp: string[] = []
  const parametersByModel: Record<string, object> = {
    'anthropic/claude-sonnet-5-5': { supports_vision: true, supports_pdf_input: true },
    'deepseek/deepseek-chat': { supports_function_calling: true },
  }
  const parametersServer = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname, searchParams } = new URL(request.url)
      const model = searchParams.get('model') ?? ''
      lookedUp.push(model)
      if (pathname !== '/api/models/parameters') return new Response('', { status: 404 })
      if (model === 'broken/model') return new Response('', { status: 400 })
      const parameters = parametersByModel[model]
      return parameters ? Response.json(parameters) : new Response('', { status: 404 })
    },
  })
  const parametersGateway = createLlmGateway({
    url: `http://localhost:${parametersServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    const models = ['anthropic/claude-sonnet-5-5', 'deepseek/deepseek-chat', 'unknown/model', 'broken/model']
    expect(await Promise.all(models.map(parametersGateway.readsImages))).toEqual([true, false, false, false])
    expect(await Promise.all(models.map(parametersGateway.readsImages))).toEqual([true, false, false, false])
    expect(lookedUp.toSorted()).toEqual(models.toSorted())
  } finally {
    parametersServer.stop(true)
  }
})

test('a consent starts on a read-only tool granted to the member, or on the first tool granted when none is read-only, never on a tool the key lacks', async () => {
  const calledTools: string[] = []
  const flowId = crypto.randomUUID()
  const consentServer = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname, origin } = new URL(request.url)
      if (pathname === '/api/governance/virtual-keys/key-1')
        return Response.json({ virtual_key: { id: 'key-1', value: 'sk-bf-1' } })
      if (pathname === `/api/oauth/per-user/flows/${flowId}/start`)
        return Response.json({ authorize_url: `${origin}/authorize` })
      const { method, params } = (await request.json()) as { method: string; params?: { name: string } }
      if (method === 'tools/list')
        return Response.json({
          result: {
            tools: [
              { name: 'docs-delete_page', annotations: { readOnlyHint: false } },
              { name: 'docs-create_page' },
              { name: 'docs-get_me', annotations: { readOnlyHint: true } },
              { name: 'wiki-update', annotations: { readOnlyHint: false } },
              { name: 'notes-append' },
            ],
          },
        })
      calledTools.push(String(params?.name))
      return new Response(`Authentication required: ${origin}/auth?flow=${flowId}`)
    },
  })
  const consentGateway = createLlmGateway({
    url: `http://localhost:${consentServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    const docs = { id: 'docs', name: 'docs', tools: ['delete_page', 'create_page', 'get_me'] }
    expect(await consentGateway.startToolConsent('key-1', docs)).toBe(
      `http://localhost:${consentServer.port}/authorize`,
    )
    const wiki = { id: 'wiki', name: 'wiki', tools: ['update'] }
    expect(await consentGateway.startToolConsent('key-1', wiki)).toBe(
      `http://localhost:${consentServer.port}/authorize`,
    )
    const notes = { id: 'notes', name: 'notes', tools: ['archive', 'append'] }
    expect(await consentGateway.startToolConsent('key-1', notes)).toBe(
      `http://localhost:${consentServer.port}/authorize`,
    )
    const sheets = { id: 'sheets', name: 'sheets', tools: ['read'] }
    expect(await consentGateway.startToolConsent('key-1', sheets).then(String, (error: Error) => error.message)).toBe(
      'The gateway grants no tool of sheets to start a consent',
    )
    expect(calledTools).toEqual(['docs-get_me', 'wiki-update', 'notes-append'])
  } finally {
    consentServer.stop(true)
  }
})

test('a tool listing the gateway answers as an event stream, as it does when a notice reaches the session during the request, is read like a JSON one', async () => {
  const flowId = crypto.randomUUID()
  const streamingServer = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname, origin } = new URL(request.url)
      if (pathname === '/api/governance/virtual-keys/key-1')
        return Response.json({ virtual_key: { id: 'key-1', value: 'sk-bf-1' } })
      if (pathname === `/api/oauth/per-user/flows/${flowId}/start`)
        return Response.json({ authorize_url: `${origin}/authorize` })
      const { method } = (await request.json()) as { method: string }
      if (method !== 'tools/list') return new Response(`Authentication required: ${origin}/auth?flow=${flowId}`)
      const listed = {
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'docs-get_me', annotations: { readOnlyHint: true } }] },
      }
      return new Response(
        `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\nevent: message\ndata: ${JSON.stringify(listed)}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  const streamingGateway = createLlmGateway({
    url: `http://localhost:${streamingServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    const docs = { id: 'docs', name: 'docs', tools: ['get_me'] }
    expect(await streamingGateway.startToolConsent('key-1', docs)).toBe(
      `http://localhost:${streamingServer.port}/authorize`,
    )
  } finally {
    streamingServer.stop(true)
  }
})

test('a session is checked with a read-only tool only, and reads unauthorized when the provider refuses its token', async () => {
  const calledTools: string[] = []
  let answer = '{"result":{"content":[{"type":"text","text":"you are alice"}]}}'
  const checkServer = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname === '/api/governance/virtual-keys/key-1')
        return Response.json({ virtual_key: { id: 'key-1', value: 'sk-bf-1' } })
      const { method, params } = (await request.json()) as { method: string; params?: { name: string } }
      if (method === 'tools/list')
        return Response.json({
          result: {
            tools: [
              { name: 'docs-delete_page', annotations: { readOnlyHint: false } },
              { name: 'docs-get_me', annotations: { readOnlyHint: true } },
              { name: 'wiki-update' },
            ],
          },
        })
      calledTools.push(String(params?.name))
      return new Response(answer)
    },
  })
  const checkGateway = createLlmGateway({
    url: `http://localhost:${checkServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    const docs = { id: 'docs', name: 'docs', tools: ['delete_page', 'get_me'] }
    expect(await checkGateway.isToolSessionAuthorized('key-1', docs)).toBe(true)
    answer =
      '{"result":{"isError":true,"content":[{"type":"text","text":"Tool execution failed: failed to establish ephemeral MCP connection: transport error: request failed with status 401: invalid_token"}]}}'
    expect(await checkGateway.isToolSessionAuthorized('key-1', docs)).toBe(false)
    const wiki = { id: 'wiki', name: 'wiki', tools: ['update'] }
    expect(await checkGateway.isToolSessionAuthorized('key-1', wiki)).toBeUndefined()
    expect(calledTools).toEqual(['docs-get_me', 'docs-get_me'])
  } finally {
    checkServer.stop(true)
  }
})

test('a server each member signs in to is set up on an admin sign-in, then lists its tools and their read-only and destructive marks through a key used once, or the names the gateway kept when that key lists none', async () => {
  const requests: { method: string; pathname: string; body: string }[] = []
  let listedTools: object[] = [
    { name: 'docs_a1b2c3-search', annotations: { readOnlyHint: true } },
    { name: 'docs_a1b2c3-delete', annotations: { readOnlyHint: false, destructiveHint: true } },
  ]
  const setupServer = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname, origin } = new URL(request.url)
      requests.push({ method: request.method, pathname, body: await request.text() })
      if (pathname === '/api/mcp/client')
        return Response.json({ authorize_url: `${origin}/authorize`, oauth_config_id: 'setup-1' })
      if (pathname === '/api/governance/virtual-keys')
        return Response.json({ virtual_key: { id: 'listing-1', value: 'sk-bf-listing' } })
      if (pathname === '/mcp') return Response.json({ result: { tools: listedTools } })
      if (pathname === '/api/mcp/clients')
        return Response.json({
          clients: [{ config: { client_id: 'c1', name: 'docs_a1b2c3' }, tools: [{ name: 'fetch' }] }],
        })
      return Response.json({})
    },
  })
  const setupGateway = createLlmGateway({
    url: `http://localhost:${setupServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    expect(await setupGateway.startMemberToolServer({ name: 'docs_a1b2c3', url: 'https://docs.test/mcp' })).toEqual({
      setupId: 'setup-1',
      authorizeUrl: `http://localhost:${setupServer.port}/authorize`,
    })
    expect(JSON.parse(requests[0]?.body ?? '{}')).toMatchObject({
      name: 'docs_a1b2c3',
      connection_string: 'https://docs.test/mcp',
      auth_type: 'per_user_oauth',
      oauth_config: {},
    })
    expect(await setupGateway.finishMemberToolServer('docs_a1b2c3', 'setup-1')).toEqual([
      { name: 'search', readOnly: true, destructive: false },
      { name: 'delete', readOnly: false, destructive: true },
    ])
    expect(requests.map(({ method, pathname }) => `${method} ${pathname}`).slice(1)).toEqual([
      'POST /api/mcp/client/setup-1/complete-oauth',
      'POST /api/governance/virtual-keys',
      'POST /mcp',
      'DELETE /api/governance/virtual-keys/listing-1',
    ])
    listedTools = []
    expect(await setupGateway.finishMemberToolServer('docs_a1b2c3', 'setup-1')).toEqual([
      { name: 'fetch', readOnly: false, destructive: false },
    ])
  } finally {
    setupServer.stop(true)
  }
})

test('the sessions of a tool are its credentials: a pending sign-in, which lets no call run, is left out', async () => {
  const sessionServer = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        sessions: [
          { id: 'flow-1', kind: 'flow', status: 'pending' },
          { id: 'token-1', kind: 'token', status: 'active' },
          { id: 'header-1', kind: 'header', status: 'active' },
        ],
      }),
  })
  const sessionGateway = createLlmGateway({
    url: `http://localhost:${sessionServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    const docs = { id: 'docs', name: 'docs', tools: ['search'] }
    expect((await sessionGateway.toolSessions('key-1', docs)).map(({ id }) => id)).toEqual(['token-1', 'header-1'])
  } finally {
    sessionServer.stop(true)
  }
})

test('a virtual key value rotated outside Spyria is read again once its cached value expires', async () => {
  let value = 'sk-bf-before'
  const rotatingServer = Bun.serve({
    port: 0,
    fetch: () => Response.json({ virtual_key: { id: 'rotating', value } }),
  })
  const rotatingGateway = createLlmGateway({
    url: `http://localhost:${rotatingServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
    virtualKeyMilliseconds: 50,
  })
  try {
    expect(await rotatingGateway.virtualKeyValue('rotating')).toBe('sk-bf-before')
    value = 'sk-bf-after'
    expect(await rotatingGateway.virtualKeyValue('rotating')).toBe('sk-bf-before')
    await Bun.sleep(60)
    expect(await rotatingGateway.virtualKeyValue('rotating')).toBe('sk-bf-after')
  } finally {
    rotatingServer.stop(true)
  }
})

test('saving a member key the gateway lost binds the key already named for the member instead of creating another, and creates one only when none has that exact name', async () => {
  const requests: string[] = []
  const namedKeys = [
    { id: 'key-other', name: 'vk_member_acme_alice2' },
    { id: 'key-alice', name: 'vk_member_acme_alice' },
  ]
  const keysServer = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname, search } = new URL(request.url)
      requests.push(`${request.method} ${pathname}${search}`)
      if (pathname === '/api/governance/virtual-keys/key-lost') return new Response('', { status: 404 })
      if (request.method === 'GET') return Response.json({ virtual_keys: namedKeys })
      if (request.method === 'POST') return Response.json({ virtual_key: { id: 'key-created', value: 'sk-bf-new' } })
      return Response.json({})
    },
  })
  const keysGateway = createLlmGateway({
    url: `http://localhost:${keysServer.port}`,
    adminUser: 'admin',
    adminPassword: 'secret',
  })
  try {
    const keys = [{ provider: 'openai', id: 'provider-key-1' }]
    expect(await keysGateway.saveVirtualKey({ id: 'key-lost', name: 'vk_member_acme_alice', keys })).toBe('key-alice')
    expect(await keysGateway.saveVirtualKey({ id: undefined, name: 'vk_member_acme_bob', keys })).toBe('key-created')
    expect(requests).toEqual([
      'PUT /api/governance/virtual-keys/key-lost',
      'GET /api/governance/virtual-keys?search=vk_member_acme_alice&limit=100',
      'PUT /api/governance/virtual-keys/key-alice',
      'GET /api/governance/virtual-keys?search=vk_member_acme_bob&limit=100',
      'POST /api/governance/virtual-keys',
    ])
  } finally {
    keysServer.stop(true)
  }
})

test("a refusal names the gateway's own reason, without any value sent with the request, cut to a line", () => {
  expect(reasonOf('{"error":{"message":"authorization server has no registration endpoint"}}')).toBe(
    'authorization server has no registration endpoint',
  )
  expect(reasonOf('{"message":"bad config"}')).toBe('bad config')
  expect(reasonOf('upstream\n  unavailable')).toBe('upstream unavailable')
  expect(reasonOf('')).toBe('')
  expect(
    reasonOf('{"error":{"message":"header x-crm-key=crm-header-value refused for https://crm.example.com"}}', {
      name: 'crm',
      headers: { 'x-crm-key': 'crm-header-value' },
    }),
  ).toBe('header x-crm-key=[sent value] refused for https://crm.example.com')
  expect(reasonOf('x'.repeat(1000))).toHaveLength(300)
})

test("a refusal that wraps the provider's own answer names only the provider's explanation", () => {
  const explanation = 'The "redirect_uris" field must use HTTPS for this provider'
  const providerAnswer = JSON.stringify({ error: 'invalid_client_metadata', error_description: explanation })
  const gatewayMessage = `failed to register OAuth client at https://bedrock-agentcore.us-east-1.amazonaws.com/oauth/register: registration failed with status 400 ${'x'.repeat(300)}: ${providerAnswer}`
  expect(reasonOf(JSON.stringify({ error: { message: gatewayMessage } }))).toBe(explanation)
  expect(reasonOf(gatewayMessage)).toBe(explanation)
})

test("a refusal whose provider gives an empty explanation keeps the gateway's own text", () => {
  expect(reasonOf('registration failed with status 400: {"error":"invalid_client","error_description":""}')).toBe(
    'registration failed with status 400: {"error":"invalid_client","error_description":""}',
  )
  expect(reasonOf('registration failed with status 400: {"error":"invalid_client","error_description":"   "}')).toBe(
    'registration failed with status 400: {"error":"invalid_client","error_description":" "}',
  )
})

test('a refusal never shows part of a value sent with the request, even one that looks like a provider answer', () => {
  const sentHeaderValue = '{"error_description":"sk-live-123456789"}'
  const refusal = JSON.stringify({ error: { message: `header x-key=${sentHeaderValue} refused` } })
  const reason = reasonOf(refusal, { headers: { 'x-key': sentHeaderValue } })
  expect(reason).toBe('header x-key=[sent value] refused')
  expect(reason).not.toContain('sk-live')
})

test('a provider explanation that decodes to a value sent with the request is redacted', () => {
  const sentSecret = 'secret"value-123'
  const providerAnswer = JSON.stringify({ error_description: `client ${sentSecret} is not allowed` })
  expect(reasonOf(`registration failed: ${providerAnswer}`, { clientSecret: sentSecret })).toBe(
    'client [sent value] is not allowed',
  )
})

test('Spyria registers itself with a provider that registers apps, for the callback the gateway uses, and only once the gateway names where members come back', async () => {
  const stripe = {
    resource: { resource: 'https://mcp.stripe.com', scopes_supported: ['mcp'] },
    authorizationServer: { registration_endpoint: 'https://access.stripe.com/mcp/oauth2/register' },
  }
  const registrations: { address: string; method?: string; body: unknown }[] = []
  let answer = Response.json({ client_id: 'spyria-client' }, { status: 201 })
  const toolServerFetch = async (address: string, init: RequestInit) => {
    registrations.push({ address, method: init.method, body: JSON.parse(String(init.body)) })
    return answer
  }
  const settings = { url: 'http://gateway.test', adminUser: 'admin', adminPassword: 'secret', toolServerFetch }
  expect(await createLlmGateway(settings).registerSignInClient(stripe)).toBeUndefined()
  expect(registrations).toEqual([])

  const registering = createLlmGateway({ ...settings, oauthBase: 'https://spyria.example/gateway-oauth/' })
  expect(await registering.registerSignInClient(stripe)).toEqual({
    clientId: 'spyria-client',
    clientSecret: '',
    scopes: ['mcp'],
  })
  expect(registrations).toEqual([
    {
      address: 'https://access.stripe.com/mcp/oauth2/register',
      method: 'POST',
      body: {
        client_name: 'Spyria',
        redirect_uris: ['https://spyria.example/gateway-oauth/api/oauth/callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'mcp',
      },
    },
  ])
  expect(
    await registering.registerSignInClient({ ...stripe, authorizationServer: { issuer: 'https://accounts.test' } }),
  ).toBeUndefined()
  expect(registrations).toHaveLength(1)

  answer = Response.json({ error: 'invalid_redirect_uri', error_description: 'secret-looking detail' }, { status: 400 })
  const refusal = await registering.registerSignInClient(stripe).then(
    () => undefined,
    (error: Error) => error.message,
  )
  expect(refusal).toBe('The provider refused to register Spyria with status 400')
})
