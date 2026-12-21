import type { GatewayKey } from '@spyria/kernel'
import { createBoundedCache, type ListedModel, withRetries } from '@spyria/kernel'
import type { LlmGateway, ToolGateway, ToolServer } from '../contracts/repositories.ts'
import { SignInNotFinished, SignInNotStarted, UnsupportedProvider } from '../domain/errors.ts'
import type { ConnectionTool } from '../domain/workspace-connection.ts'
import {
  readSignInMetadata,
  registerSignInClient,
  type ToolServerFetch,
  unconfiguredToolServerFetch,
} from './tool-server-metadata.ts'

export type LlmGatewaySettings = {
  url: string
  adminUser: string
  adminPassword: string
  timeoutMilliseconds?: number
  toolServerListMilliseconds?: number
  virtualKeyMilliseconds?: number
  toolServerFetch?: ToolServerFetch
  oauthBase?: string
}
type McpClient = {
  config: { client_id: string; name: string; auth_type: string; headers?: Record<string, unknown> }
  tools?: { name?: string }[]
}
type ListedTool = { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }
type McpConfig = { id: number; mcp_client: { name: string }; tools_to_execute: string[] }
type BifrostGateway = LlmGateway &
  ToolGateway & {
    url: string
    listedModels(): readonly ListedModel[]
    refreshListedModels(): Promise<void>
    readsImages(modelId: string): Promise<boolean>
  }

const notFound = 404
const mcpClientPageSize = 100
const virtualKeySearchLimit = 100
const maximumCachedVirtualKeys = 1000
const maximumCachedModelInputs = 1000
const unauthorizedToolAnswer = /Authentication required for |request failed with status 401\b/
const openAiCompatibleProviderAt = (baseUrl: string) => ({
  network_config: { base_url: baseUrl },
  custom_provider_config: {
    base_provider_type: 'openai',
    request_path_overrides: {
      chat_completion: '/chat/completions',
      chat_completion_stream: '/chat/completions',
      list_models: '/models',
    },
  },
})
const providersCreatedOnDemand: Record<string, object> = {
  openai: {},
  anthropic: {},
  mistral: {},
  typesafe: {},
  openrouter: {},
  gemini: {},
  xai: {},
  deepseek: {},
  zai: openAiCompatibleProviderAt('https://api.z.ai/api/paas/v4'),
  meta: openAiCompatibleProviderAt('https://api.meta.ai/v1'),
}
const modelListMilliseconds = 60 * 60 * 1000
const failedModelLookupMilliseconds = 60 * 1000
const modelListSize = 5000
type Prices = { input_cost_per_token?: number; output_cost_per_token?: number }
type ModelDetails = Prices & {
  name: string
  provider: string
  max_input_tokens?: number
  is_deprecated?: boolean
  overridden_pricing?: Prices
}
const dollarsPerMillionOf = (perToken: number | undefined) =>
  perToken === undefined ? undefined : Number((perToken * 1_000_000).toPrecision(12))

const reasonLength = 300
const providerExplanation = /"error_description"\s*:\s*("(?:[^"\\]|\\.)*")/
const decodedJsonString = (quoted: string) => {
  try {
    return JSON.parse(quoted) as string
  } catch {
    return undefined
  }
}
const providerExplanationOf = (text: string) => {
  const quoted = providerExplanation.exec(text)?.[1]
  const explanation = quoted === undefined ? undefined : decodedJsonString(quoted)
  return explanation?.trim() ? explanation : text
}
const sentTextsOf = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : value && typeof value === 'object'
      ? Object.values(value).flatMap(sentTextsOf)
      : []
export const reasonOf = (answer: string, sent?: object) => {
  const parsed = (() => {
    try {
      return JSON.parse(answer) as { error?: { message?: unknown } | string; message?: unknown }
    } catch {
      return undefined
    }
  })()
  const error = parsed?.error
  const stated = typeof error === 'object' ? error?.message : (error ?? parsed?.message)
  const sentTexts = sentTextsOf(sent).filter((sentText) => sentText.length >= 8)
  const withoutSentValues = (text: string) =>
    sentTexts.reduce((reason, sentText) => reason.replaceAll(sentText, '[sent value]'), text)
  const redacted = withoutSentValues(
    providerExplanationOf(withoutSentValues(typeof stated === 'string' ? stated : answer)),
  )
  return redacted.replace(/\s+/g, ' ').trim().slice(0, reasonLength)
}

class GatewayRefusal extends Error {
  readonly reason: string

  constructor(message: string, reason: string) {
    super(message)
    this.reason = reason
  }
}

export const createLlmGateway = ({
  url,
  adminUser,
  adminPassword,
  timeoutMilliseconds = 10_000,
  toolServerListMilliseconds = 10_000,
  virtualKeyMilliseconds = 60_000,
  toolServerFetch = unconfiguredToolServerFetch,
  oauthBase,
}: LlmGatewaySettings): BifrostGateway => {
  const authorization = `Basic ${btoa(`${adminUser}:${adminPassword}`)}`
  const virtualKeyValues = createBoundedCache<string, { value: string; readAt: number }>(maximumCachedVirtualKeys)
  const imageReading = createBoundedCache<string, { readsImages: boolean; expiresAt: number }>(maximumCachedModelInputs)
  let listing: { models: readonly ListedModel[]; loadedAt: number; loading?: Promise<void> } = {
    models: [],
    loadedAt: 0,
  }
  const listModels = async () => {
    const { body } = await request('GET', `/api/models/details?limit=${modelListSize}`)
    return ((body.models ?? []) as ModelDetails[]).flatMap((model): ListedModel[] => {
      const prices = model.overridden_pricing ?? model
      return model.is_deprecated
        ? []
        : [
            {
              id: `${model.provider}/${model.name}`,
              contextWindow: model.max_input_tokens,
              dollarsPerMillionInputTokens: dollarsPerMillionOf(prices.input_cost_per_token),
              dollarsPerMillionOutputTokens: dollarsPerMillionOf(prices.output_cost_per_token),
            },
          ]
    })
  }
  const request = async (method: string, path: string, body?: object, toleratedStatus = notFound) => {
    const send = (signal: AbortSignal) =>
      fetch(`${url}${path}`, {
        method,
        headers: { authorization, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
        signal,
      })
    const response =
      method === 'POST'
        ? await send(AbortSignal.timeout(timeoutMilliseconds))
        : await withRetries(send, { timeoutMilliseconds })
    if (!response.ok && response.status !== toleratedStatus) {
      const reason = reasonOf(await response.text(), body)
      throw new GatewayRefusal(
        `The gateway answered ${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} with ${response.status}${reason && `: ${reason}`}`,
        reason,
      )
    }
    const text = response.ok ? await response.text() : ''
    return { found: response.ok, body: JSON.parse(text || '{}') as Record<string, unknown> }
  }
  const virtualKeyOf = (body: Record<string, unknown>) => body.virtual_key as { id: string; value: string }
  const bindingOf = (keys: GatewayKey[]) => ({
    provider_configs: [...new Set(keys.map((key) => key.provider))].map((provider) => ({
      provider,
      weight: 1,
      allowed_models: ['*'],
      key_ids: keys.filter((key) => key.provider === provider).map((key) => key.id),
    })),
  })
  let toolServerList: { servers: Promise<ToolServer[]>; loadedAt: number } | undefined
  const mcpClients = async () => {
    const clients: McpClient[] = []
    for (;;) {
      const { body } = await request('GET', `/api/mcp/clients?limit=${mcpClientPageSize}&offset=${clients.length}`)
      const page = (body.clients as McpClient[] | null) ?? []
      clients.push(...page)
      if (page.length === 0 || clients.length >= Number(body.total_count ?? clients.length)) return clients
    }
  }
  const clientNamed = async (name: string) => (await mcpClients()).find(({ config }) => config.name === name)
  const freshToolServers = async () =>
    (await mcpClients()).map(
      ({ config, tools }): ToolServer => ({
        id: config.client_id,
        name: config.name,
        tools: (tools ?? []).flatMap((tool) => tool.name ?? []),
      }),
    )
  const toolServers = () => {
    if (!toolServerList || Date.now() - toolServerList.loadedAt > toolServerListMilliseconds) {
      const servers = freshToolServers()
      toolServerList = { servers, loadedAt: Date.now() }
      servers.catch(() => {
        if (toolServerList?.servers === servers) toolServerList = undefined
      })
    }
    return toolServerList.servers
  }
  const toolConfigsOf = async (virtualKeyId: string) => {
    const { body } = await request('GET', `/api/governance/virtual-keys/${virtualKeyId}`)
    return ((body.virtual_key as { mcp_configs?: McpConfig[] }).mcp_configs ?? []).map((config) => ({
      id: config.id,
      mcp_client_name: config.mcp_client.name,
      tools_to_execute: config.tools_to_execute,
    }))
  }
  const finishToolConsent = async (callbackQuery: string) => {
    const response = await fetch(`${url}/api/oauth/callback${callbackQuery}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMilliseconds),
    })
    return /auth-success|status=success/.test(response.headers.get('location') ?? '')
  }
  const mcpAnswerOf = (text: string): object => {
    const events = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
    const messages = (events.length > 0 ? events : [text]).flatMap((part) => {
      try {
        return [JSON.parse(part) as object]
      } catch {
        return []
      }
    })
    return messages.find((message) => 'result' in message || 'error' in message) ?? {}
  }
  const mcpRequest = (virtualKeyValue: string | undefined, method: string, params?: object) =>
    fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${virtualKeyValue}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMilliseconds),
    })
  const listedToolsOf = async (virtualKeyValue: string | undefined) => {
    const { result } = mcpAnswerOf(await (await mcpRequest(virtualKeyValue, 'tools/list')).text()) as {
      result?: { tools?: ListedTool[] }
    }
    return result?.tools ?? []
  }
  const listedServerTools = async (name: string) => {
    const listingKey = virtualKeyOf(
      (
        await request('POST', '/api/governance/virtual-keys', {
          name: `vk_listing_${crypto.randomUUID()}`,
          is_active: true,
          mcp_configs: [{ mcp_client_name: name, tools_to_execute: ['*'] }],
        })
      ).body,
    )
    try {
      return (await listedToolsOf(listingKey.value)).map(
        (tool): ConnectionTool => ({
          name: tool.name.slice(name.length + 1),
          readOnly: tool.annotations?.readOnlyHint === true,
          destructive: tool.annotations?.destructiveHint === true,
        }),
      )
    } finally {
      await request('DELETE', `/api/governance/virtual-keys/${listingKey.id}`)
    }
  }
  const grantedToolsOf = async (virtualKeyValue: string | undefined, server: ToolServer) =>
    (await listedToolsOf(virtualKeyValue)).filter((tool) => tool.name.startsWith(`${server.name}-`))
  const readOnlyToolOf = async (virtualKeyValue: string | undefined, server: ToolServer) =>
    (await grantedToolsOf(virtualKeyValue, server)).find((tool) => tool.annotations?.readOnlyHint === true)?.name
  const consentToolOf = async (virtualKeyValue: string | undefined, server: ToolServer) => {
    const granted = await grantedToolsOf(virtualKeyValue, server)
    const consentTool = (granted.find((tool) => tool.annotations?.readOnlyHint === true) ?? granted[0])?.name
    if (!consentTool) throw new Error(`The gateway grants no tool of ${server.name} to start a consent`)
    return consentTool
  }
  const gateway: BifrostGateway = {
    url,
    refreshListedModels: () => {
      listing.loading ??= listModels().then(
        (models) => {
          listing = { models, loadedAt: Date.now() }
        },
        () => {
          listing.loading = undefined
        },
      )
      return listing.loading
    },
    listedModels: () => {
      if (listing.models.length === 0 || Date.now() - listing.loadedAt > modelListMilliseconds)
        void gateway.refreshListedModels()
      return listing.models
    },
    readsImages: async (modelId) => {
      const cached = imageReading.get(modelId)
      if (cached && Date.now() < cached.expiresAt) return cached.readsImages
      const looked = await request('GET', `/api/models/parameters?model=${encodeURIComponent(modelId)}`).then(
        ({ found, body }) => ({
          readsImages: found && body.supports_vision === true,
          keptMilliseconds: modelListMilliseconds,
        }),
        () => ({ readsImages: false, keptMilliseconds: failedModelLookupMilliseconds }),
      )
      imageReading.set(modelId, { readsImages: looked.readsImages, expiresAt: Date.now() + looked.keptMilliseconds })
      return looked.readsImages
    },
    toolServers,
    finishToolConsent,
    addToolServer: async ({ name, url: endpoint, secretHeader }) => {
      await request('POST', '/api/mcp/client', {
        name,
        connection_type: 'http',
        connection_string: endpoint,
        tools_to_execute: ['*'],
        auth_type: secretHeader ? 'headers' : 'none',
        ...(secretHeader && { headers: { [secretHeader.name]: secretHeader.value } }),
      })
      toolServerList = undefined
      return listedServerTools(name)
    },
    signInMetadataOf: (endpoint) => readSignInMetadata(toolServerFetch, endpoint, timeoutMilliseconds),
    registerSignInClient: async (metadata) =>
      oauthBase
        ? registerSignInClient(
            toolServerFetch,
            metadata,
            `${oauthBase.replace(/\/+$/, '')}/api/oauth/callback`,
            timeoutMilliseconds,
          )
        : undefined,
    startMemberToolServer: async ({ name, url: endpoint, oauthClient }) => {
      const { body } = await request('POST', '/api/mcp/client', {
        name,
        connection_type: 'http',
        connection_string: endpoint,
        tools_to_execute: ['*'],
        auth_type: 'per_user_oauth',
        oauth_config: oauthClient
          ? { client_id: oauthClient.clientId, client_secret: oauthClient.clientSecret, scopes: oauthClient.scopes }
          : {},
      }).catch((error: unknown) => {
        throw error instanceof GatewayRefusal ? new SignInNotStarted(error.reason) : error
      })
      toolServerList = undefined
      if (!body.oauth_config_id || !body.authorize_url) throw new Error(`The gateway started no sign-in for ${name}`)
      return { setupId: String(body.oauth_config_id), authorizeUrl: String(body.authorize_url) }
    },
    finishMemberToolServer: async (name, setupId) => {
      await request('POST', `/api/mcp/client/${setupId}/complete-oauth`).catch((error: unknown) => {
        throw error instanceof GatewayRefusal ? new SignInNotFinished(error.reason) : error
      })
      toolServerList = undefined
      const listed = await listedServerTools(name)
      if (listed.length > 0) return listed
      return ((await clientNamed(name))?.tools ?? []).flatMap((tool) =>
        tool.name ? [{ name: tool.name, readOnly: false, destructive: false }] : [],
      )
    },
    replaceToolServerHeader: async (name, secretHeader) => {
      const client = await clientNamed(name)
      if (!client) throw new Error(`The gateway has no tool server ${name}`)
      await request('PUT', `/api/mcp/client/${client.config.client_id}`, {
        ...client.config,
        headers: secretHeader ? { [secretHeader.name]: secretHeader.value } : {},
      })
    },
    removeToolServer: async (name) => {
      const client = await clientNamed(name)
      if (client) await request('DELETE', `/api/mcp/client/${client.config.client_id}`)
      toolServerList = undefined
    },
    setToolGrants: async (virtualKeyId, workspaceGrants) => {
      const [servers, configs] = await Promise.all([toolServers(), toolConfigsOf(virtualKeyId)])
      const granted = servers.flatMap(({ name }) => {
        const config = configs.find(({ mcp_client_name }) => mcp_client_name === name)
        const tools = workspaceGrants[name] ?? []
        return tools.length > 0
          ? [{ ...(config && { id: config.id }), mcp_client_name: name, tools_to_execute: tools }]
          : []
      })
      const isUnchanged =
        granted.length === configs.length &&
        granted.every((grant) => {
          const config = configs.find(({ mcp_client_name }) => mcp_client_name === grant.mcp_client_name)
          return config && config.tools_to_execute.join() === grant.tools_to_execute.join()
        })
      if (!isUnchanged) await request('PUT', `/api/governance/virtual-keys/${virtualKeyId}`, { mcp_configs: granted })
    },
    startToolConsent: async (virtualKeyId, server) => {
      const virtualKeyValue = await gateway.virtualKeyValue(virtualKeyId)
      const consentTool = await consentToolOf(virtualKeyValue, server)
      const response = await mcpRequest(virtualKeyValue, 'tools/call', { name: consentTool, arguments: {} })
      const flowId = (await response.text()).match(/flow=([0-9a-f-]{36})/)?.[1]
      if (!flowId) throw new Error(`The gateway started no consent for ${server.name}`)
      return String((await request('GET', `/api/oauth/per-user/flows/${flowId}/start`)).body.authorize_url)
    },
    toolSessions: async (virtualKeyId, server) =>
      (
        (await request('GET', `/api/mcp/sessions?virtual_key_id=${virtualKeyId}&mcp_client_id=${server.id}`)).body
          .sessions as { id: string; status: string; kind: string }[]
      ).filter(({ kind }) => kind !== 'flow'),
    isToolSessionAuthorized: async (virtualKeyId, server) => {
      const virtualKeyValue = await gateway.virtualKeyValue(virtualKeyId)
      const readOnlyTool = await readOnlyToolOf(virtualKeyValue, server)
      if (!readOnlyTool) return undefined
      const answer = await (
        await mcpRequest(virtualKeyValue, 'tools/call', { name: readOnlyTool, arguments: {} })
      ).text()
      return !unauthorizedToolAnswer.test(answer)
    },
    removeToolSession: async (sessionId) => {
      await request('DELETE', `/api/mcp/sessions/${sessionId}`)
    },
    addProviderKey: async ({ provider, name, secret }) => {
      const keyBody = { name, value: secret.reveal(), models: ['*'], weight: 1 }
      let added = await request('POST', `/api/providers/${provider}/keys`, keyBody)
      const setup = providersCreatedOnDemand[provider]
      if (!added.found && setup) {
        await request('POST', '/api/providers', { provider, keys: [], ...setup })
        added = await request('POST', `/api/providers/${provider}/keys`, keyBody)
      }
      if (!added.found) throw new UnsupportedProvider(provider)
      listing = { models: listing.models, loadedAt: 0 }
      void gateway.refreshListedModels()
      return { provider, id: String(added.body.id) }
    },
    removeProviderKey: async ({ provider, id }) => {
      await request('DELETE', `/api/providers/${provider}/keys/${id}`)
    },
    virtualKeyNamed: async (name) => {
      const { body } = await request(
        'GET',
        `/api/governance/virtual-keys?search=${encodeURIComponent(name)}&limit=${virtualKeySearchLimit}`,
      )
      return ((body.virtual_keys ?? []) as { id: string; name: string }[]).find((key) => key.name === name)?.id
    },
    saveVirtualKey: async ({ id, name, keys }) => {
      const isBound = async (savedId: string) =>
        (await request('PUT', `/api/governance/virtual-keys/${savedId}`, bindingOf(keys))).found
      if (id && (await isBound(id))) return id
      const namedId = await gateway.virtualKeyNamed(name)
      if (namedId && (await isBound(namedId))) return namedId
      const { body } = await request('POST', '/api/governance/virtual-keys', {
        name,
        is_active: true,
        ...bindingOf(keys),
      })
      const created = virtualKeyOf(body)
      virtualKeyValues.set(created.id, { value: created.value, readAt: Date.now() })
      return created.id
    },
    removeVirtualKey: async (id) => {
      virtualKeyValues.delete(id)
      await request('DELETE', `/api/governance/virtual-keys/${id}`)
    },
    virtualKeyValue: async (id) => {
      const cached = virtualKeyValues.get(id)
      if (cached && Date.now() - cached.readAt < virtualKeyMilliseconds) return cached.value
      const read = await request('GET', `/api/governance/virtual-keys/${id}`)
      if (!read.found) {
        virtualKeyValues.delete(id)
        return undefined
      }
      const { value } = virtualKeyOf(read.body)
      virtualKeyValues.set(id, { value, readAt: Date.now() })
      return value
    },
  }
  return gateway
}
