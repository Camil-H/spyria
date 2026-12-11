import { type HarnessId, harnesses } from '@spyria/kernel'
import {
  type AgentClient,
  type AgentConversation,
  type AgentEndpoint,
  type AgentLlmChoice,
  AgentStartFailure,
  type PiLaunch,
  type PiModel,
  type RepositoryCheckout,
  type SavedAttachment,
  type SubConversation,
} from '../contracts/agent.ts'
import type { AgentEvent } from '../domain/agent-events.ts'
import { delegateTimeoutSeconds } from '../domain/delegation.ts'
import { githubToolsPath } from '../domain/github-tools.ts'
import { hasAdaptiveThinking, piModelOf } from '../domain/session-routing.ts'
import { catalogueToolsPath, spyriaToolsPath } from '../domain/spyria-tools.ts'
import { spyriaToolTimeoutSeconds } from '../domain/tool-calls.ts'
import { webSearchTimeoutSeconds, webToolsPath } from '../domain/web-search.ts'
import type { DownloadFailure, PreparedDownload } from '../domain/workspace-downloads.ts'

export type AgentLlm = { model: string }

const requestTimeoutMilliseconds = 30_000
const checkoutTimeoutMilliseconds = 120_000
const bundleTimeoutMilliseconds = 110_000
const attachmentTimeoutMilliseconds = 120_000
export const attachmentPieceBytes = 2 * 1024 * 1024
const downloadTimeoutMilliseconds = 120_000
const downloadFailures: readonly DownloadFailure[] = ['missing', 'too_large', 'changed', 'busy']
const notFoundStatus = 404
const conflictStatus = 409

const send = (
  endpoint: AgentEndpoint,
  method: string,
  path: string,
  body?: object,
  timeoutMilliseconds = requestTimeoutMilliseconds,
) =>
  endpoint.transport.fetch({
    method,
    path,
    headers: { 'content-type': 'application/json', 'x-session-api-key': endpoint.apiKey },
    body: body && JSON.stringify(body),
    timeoutMilliseconds,
  })

const repositoryLaunchOf = ({
  url,
  token,
  baseBranch,
  workingBranch,
  startBranch,
  author,
  setupCommand,
}: RepositoryCheckout) => ({
  url,
  token,
  base_branch: baseBranch,
  working_branch: workingBranch,
  ...(startBranch && { start_branch: startBranch }),
  ...(author && { author }),
  ...(setupCommand && { setup_command: setupCommand }),
})
const call = async (
  endpoint: AgentEndpoint,
  method: string,
  path: string,
  body?: object,
  timeoutMilliseconds?: number,
) => {
  const response = await send(endpoint, method, path, body, timeoutMilliseconds)
  if (response.status === notFoundStatus && method === 'GET') return undefined
  if (response.status >= 300) throw new Error(`spyria-agent answered ${method} ${path} with ${response.status}`)
  return JSON.parse(response.body || '{}') as Record<string, unknown>
}

const promptContentOf = (text: string, attachments: readonly SavedAttachment[]) => [
  { type: 'text', text },
  ...attachments.map(({ path, mediaType }) => ({ type: 'attachment', path, mimeType: mediaType })),
]

const spyriaAgentEventOf = (data: string): AgentEvent | undefined => {
  try {
    const { id, seq, timestamp, completed, update } = JSON.parse(data)
    return typeof id === 'string' && typeof timestamp === 'string' && typeof update === 'object'
      ? { id, kind: 'ACPUpdate', timestamp, seq, completed, update }
      : undefined
  } catch {
    return undefined
  }
}

const mcpServerOf = (endpoint: AgentEndpoint, path: string, token: string) => ({
  url: endpoint.transport.gatewayUrl.replace(/\/v1$/, path),
  transport: 'http',
  headers: { Authorization: `Bearer ${token}` },
})

const toolsUrlVariableOf = (gatewayUrl: string) => `SPYRIA_TOOLS_URL=${gatewayUrl.replace(/\/v1$/, catalogueToolsPath)}`

const harnessConversationOf = (
  endpoint: AgentEndpoint,
  llmToken: string,
  harness: HarnessId,
  { resumeSessionId, adapterModel, effort }: AgentLlmChoice,
  hasRepository: boolean,
) => ({
  agent: {
    acp_command: ['env', toolsUrlVariableOf(endpoint.transport.gatewayUrl), ...harnesses[harness].launch.slice(1)],
    mcp_config: {
      spyria: mcpServerOf(endpoint, spyriaToolsPath, llmToken),
      tools: mcpServerOf(endpoint, catalogueToolsPath, llmToken),
      ...(hasRepository && { github: mcpServerOf(endpoint, githubToolsPath, llmToken) }),
    },
    ...(resumeSessionId && { acp_resume_session_id: resumeSessionId }),
    ...(adapterModel && { acp_model: adapterModel }),
    ...(effort && { acp_thought_level: effort }),
  },
  secrets: { SPYRIA_MCP_TOKEN: { kind: 'StaticSecret', value: llmToken } },
})

const piSettings = {
  quietStartup: true,
  enableInstallTelemetry: false,
  retry: { enabled: false },
  extensions: ['/usr/local/lib/spyria/pi/spyria-compaction.ts', '/usr/local/lib/spyria/pi/spyria-tools.ts'],
  skills: ['/usr/local/lib/spyria/skills'],
}
const adaptiveThinkingSettings = {
  thinkingLevelMap: { off: null },
  compat: { forceAdaptiveThinking: true, supportsTemperature: false },
}
const piProviderOf = (baseUrl: string, api: string, models: readonly PiModel[]) => ({
  baseUrl,
  api,
  apiKey: `\${SPYRIA_LLM_TOKEN}`,
  models: models.map(({ id, name, reasoning, readsImages, contextWindow }) => ({
    id,
    name,
    reasoning,
    input: readsImages ? ['text', 'image'] : ['text'],
    ...(contextWindow !== undefined && { contextWindow }),
    ...(api === 'openai-completions' && {
      compat: { supportsLongCacheRetention: false, ...(!id.startsWith('openai/') && { supportsDeveloperRole: false }) },
    }),
    ...(api === 'anthropic-messages' && hasAdaptiveThinking(id) && adaptiveThinkingSettings),
  })),
})
const piMcpServerOf = (gatewayUrl: string, path: string, exposure: 'direct' | 'codemode' = 'direct') => ({
  url: gatewayUrl.replace(/\/v1$/, path),
  headers: { Authorization: `Bearer \${SPYRIA_MCP_TOKEN}` },
  exposure,
})
// Pi adds a server's description to the search text of each of its tools: a domain word here would match them all
const catalogueDescription = 'The services this workspace connected; reach their tools from codemode scripts'
const piLauncherOf = (directory: string) => `set -e
export PI_CODING_AGENT_DIR="$HOME/.pi/${directory}"
mkdir -p "$PI_CODING_AGENT_DIR"
write() { printf %s "$2" > "$PI_CODING_AGENT_DIR/$1.tmp"; mv "$PI_CODING_AGENT_DIR/$1.tmp" "$PI_CODING_AGENT_DIR/$1"; }
write models.json "$SPYRIA_PI_MODELS"
write settings.json "$SPYRIA_PI_SETTINGS"
write mcp.json "$SPYRIA_PI_MCP"
exec pi --mode rpc --no-themes`

export const piCommandOf = (
  gatewayUrl: string,
  { models, compactionModel, compaction }: PiLaunch,
  { sub, hasRepository = false }: { sub: boolean; hasRepository?: boolean },
) => {
  const anthropicModels = models.filter((model) => model.id.startsWith('anthropic/'))
  const otherModels = models.filter((model) => !anthropicModels.includes(model))
  const providers = {
    ...(otherModels.length > 0 && { spyria: piProviderOf(gatewayUrl, 'openai-completions', otherModels) }),
    ...(anthropicModels.length > 0 && {
      'spyria-anthropic': piProviderOf(gatewayUrl.replace(/\/v1$/, ''), 'anthropic-messages', anthropicModels),
    }),
  }
  const mcpServers = {
    spyria: { ...piMcpServerOf(gatewayUrl, spyriaToolsPath), timeout: spyriaToolTimeoutSeconds },
    tools: {
      ...piMcpServerOf(gatewayUrl, catalogueToolsPath, 'codemode'),
      description: catalogueDescription,
      timeout: spyriaToolTimeoutSeconds,
    },
    web: { ...piMcpServerOf(gatewayUrl, webToolsPath), timeout: webSearchTimeoutSeconds },
    ...(!sub && { router: { ...piMcpServerOf(gatewayUrl, '/mcp/router'), timeout: delegateTimeoutSeconds } }),
    ...(!sub &&
      hasRepository && {
        github: { ...piMcpServerOf(gatewayUrl, githubToolsPath), timeout: spyriaToolTimeoutSeconds },
      }),
  }
  return [
    'env',
    'PI_OFFLINE=1',
    'PI_SKIP_VERSION_CHECK=1',
    'PI_TELEMETRY=0',
    ...(sub ? [] : ['PI_CACHE_RETENTION=long']),
    toolsUrlVariableOf(gatewayUrl),
    `SPYRIA_COMPACTION_MODEL=${piModelOf(compactionModel)}`,
    `SPYRIA_PI_MODELS=${JSON.stringify({ providers })}`,
    `SPYRIA_PI_SETTINGS=${JSON.stringify({ ...piSettings, ...(compaction && { compaction }) })}`,
    `SPYRIA_PI_MCP=${JSON.stringify({ mcpServers })}`,
    'sh',
    '-c',
    piLauncherOf(sub ? 'sub' : 'agent'),
  ]
}

const piConversationOf = (
  endpoint: AgentEndpoint,
  llmToken: string,
  pi: PiLaunch,
  { resumeSessionId, adapterModel, effort }: AgentLlmChoice,
  sub: SubConversation | undefined,
  hasRepository: boolean,
) => ({
  agent: {
    acp_command: piCommandOf(endpoint.transport.gatewayUrl, pi, { sub: Boolean(sub), hasRepository }),
    adapter: 'pi-rpc',
    ...(resumeSessionId && { acp_resume_session_id: resumeSessionId }),
    ...(adapterModel && { acp_model: adapterModel }),
    ...(adapterModel && effort && { acp_thought_level: effort }),
  },
  secrets: {
    SPYRIA_LLM_TOKEN: { kind: 'StaticSecret', value: llmToken },
    SPYRIA_MCP_TOKEN: { kind: 'StaticSecret', value: llmToken },
  },
})

export const createSpyriaAgentClient = (): AgentClient => ({
  createConversation: async (conversation, llmToken, llm, sub, checkout) => {
    const created = await call(
      conversation,
      'POST',
      '/api/conversations',
      {
        id: conversation.conversationId,
        ...('harness' in llm
          ? harnessConversationOf(conversation, llmToken, llm.harness, llm, Boolean(checkout))
          : piConversationOf(conversation, llmToken, llm.pi, llm, sub, Boolean(checkout))),
        workspace: { kind: 'LocalWorkspace', working_dir: '/workspace/project' },
        autotitle: false,
        ...(sub && { parent_conversation_id: sub.parentConversationId }),
        ...(checkout && { repository: repositoryLaunchOf(checkout) }),
      },
      checkout && checkoutTimeoutMilliseconds,
    )
    if (created?.execution_status === 'error') {
      await call(conversation, 'DELETE', `/api/conversations/${conversation.conversationId}`).catch(() => undefined)
      throw new AgentStartFailure(String(created.error))
    }
  },
  switchModel: async (conversation, model, thoughtLevel) => {
    await call(conversation, 'POST', `/api/conversations/${conversation.conversationId}/switch_acp_model`, {
      ...(model && { model }),
      ...(thoughtLevel && { thoughtLevel }),
    })
  },
  sendMessage: async (conversation, text, promptId, attachments = []) => {
    await call(conversation, 'POST', `/api/conversations/${conversation.conversationId}/events`, {
      role: 'user',
      content: promptContentOf(text, attachments),
      run: true,
      ...(promptId && { prompt_id: promptId }),
    })
  },
  joinTurn: async (conversation, text, promptId, attachments = []) => {
    const response = await send(conversation, 'POST', `/api/conversations/${conversation.conversationId}/joins`, {
      content: promptContentOf(text, attachments),
      prompt_id: promptId,
    })
    if (response.status === conflictStatus) return false
    if (response.status >= 300) throw new Error(`spyria-agent answered the join with ${response.status}`)
    return true
  },
  saveAttachment: async (conversation, { id, name, content, replaces }) => {
    const target = replaces ? { replaces } : { isUpload: true }
    const bytes = Buffer.from(content)
    const savedWhole = (attachment: object) =>
      call(
        conversation,
        'POST',
        `/api/conversations/${conversation.conversationId}/attachments`,
        attachment,
        attachmentTimeoutMilliseconds,
      )
    const savedPiece = (offset: number) =>
      call(
        conversation,
        'POST',
        `/api/conversations/${conversation.conversationId}/attachment_pieces`,
        {
          id,
          name,
          content: bytes.subarray(offset, offset + attachmentPieceBytes).toString('base64'),
          offset,
          isLast: offset + attachmentPieceBytes >= bytes.length,
          ...target,
        },
        attachmentTimeoutMilliseconds,
      )
    let saved: Record<string, unknown> | undefined
    if (bytes.length <= attachmentPieceBytes)
      saved = await savedWhole({ id, name, content: bytes.toString('base64'), ...target })
    else for (let offset = 0; offset < bytes.length; offset += attachmentPieceBytes) saved = await savedPiece(offset)
    if (typeof saved?.path !== 'string') throw new Error('spyria-agent saved the attachment without saying where')
    return saved.path
  },
  answerQuestion: async (conversation, questionId, answer) =>
    (
      await send(
        conversation,
        'POST',
        `/api/conversations/${conversation.conversationId}/questions/${questionId}`,
        answer,
      )
    ).status,
  statusOf: async (conversation) => {
    const read = await call(conversation, 'GET', `/api/conversations/${conversation.conversationId}`)
    return read && String(read.execution_status)
  },
  interrupt: async (conversation, promptId) => {
    await call(
      conversation,
      'POST',
      `/api/conversations/${conversation.conversationId}/interrupt`,
      promptId ? { prompt_id: promptId } : {},
    )
  },
  restartConversation: async (conversation) =>
    String(
      (
        await call(
          conversation,
          'POST',
          `/api/conversations/${conversation.conversationId}/restart`,
          {},
          checkoutTimeoutMilliseconds,
        )
      )?.execution_status,
    ),
  deleteConversation: async (conversation) => {
    await call(conversation, 'DELETE', `/api/conversations/${conversation.conversationId}`)
  },
  readWorkspace: (endpoint, path) => call(endpoint, 'GET', path),
  readMedia: async (endpoint, path) => {
    const response = await send(endpoint, 'GET', `/api/workspace/media?${new URLSearchParams({ path })}`)
    if (response.status !== 200) return undefined
    const { content } = JSON.parse(response.body) as { content?: unknown }
    return typeof content === 'string' ? new Uint8Array(Buffer.from(content, 'base64')) : undefined
  },
  prepareDownload: async (endpoint, path) => {
    const response = await send(endpoint, 'POST', '/api/workspace/download', { path }, downloadTimeoutMilliseconds)
    const answer = JSON.parse(response.body || '{}') as Partial<PreparedDownload> & { error?: unknown }
    const failure = downloadFailures.find((known) => known === answer.error)
    if (response.status === 422 && failure) return { failure }
    if (response.status !== 200 || typeof answer.token !== 'string' || typeof answer.name !== 'string')
      return { failure: 'missing' }
    return { token: answer.token, name: answer.name, size: Number(answer.size) }
  },
  forgetDownload: async (endpoint, token) => {
    await send(endpoint, 'POST', '/api/workspace/forget', { token })
  },
  readDownloadChunk: async (endpoint, token, { start, end }) => {
    const query = new URLSearchParams({ token, start: String(start), end: String(end) })
    const response = await send(endpoint, 'GET', `/api/workspace/chunk?${query}`)
    if (response.status !== 200) return undefined
    const { content } = JSON.parse(response.body) as { content?: unknown }
    return typeof content === 'string' ? new Uint8Array(Buffer.from(content, 'base64')) : undefined
  },
  bundleBranch: async (endpoint, branch, prerequisite) => {
    const response = await send(
      endpoint,
      'POST',
      '/api/workspace/bundle',
      { branch, prerequisite },
      bundleTimeoutMilliseconds,
    )
    const { bundle, error } = JSON.parse(response.body || '{}') as { bundle?: string; error?: string }
    if (response.status === 200 && typeof bundle === 'string') return { bundle }
    return { failure: error ?? `spyria-agent answered the bundle request with ${response.status}` }
  },
  actOnWorkspace: async (endpoint, action, body) => {
    const response = await send(endpoint, 'POST', `/api/workspace/${action}`, body, bundleTimeoutMilliseconds)
    const { error, ...answer } = JSON.parse(response.body || '{}') as { error?: string }
    if (response.status === 200) return answer
    return { failure: error ?? `spyria-agent answered the ${action} request with ${response.status}` }
  },
  openEvents: (conversation: AgentConversation, last, listener) => {
    const { conversationId } = conversation
    const after = last?.id.startsWith(`${conversationId}:`) ? (last.seq ?? 0) : 0
    const socket = conversation.transport.openSocket(`/sockets/events/${conversationId}?after=${after}`, {
      onOpen: () => socket.send(JSON.stringify({ type: 'auth', session_api_key: conversation.apiKey })),
      onMessage: (data) => {
        const event = spyriaAgentEventOf(data)
        if (event) listener.onEvent(event)
      },
      onClose: listener.onClose,
    })
    return socket
  },
})
