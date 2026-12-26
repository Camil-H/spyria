import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import {
  type AgentChat,
  awaitTaskTool,
  checkTaskTool,
  genericModelCallNoticeOf,
  githubToolDefinitions,
  githubToolsInstructions,
  githubToolsPath,
  guestPrompterOf,
  isGuestToolMethod,
  isReadOnlySpyriaTool,
  isSpyriaTool,
  type ModelCallFailure,
  modelNotAllowedNoticeOf,
  publicModelNameOf,
  routerTools,
  spyriaCommandInstructions,
  spyriaTools,
  spyriaToolsPath,
  switchedToolServersOf,
  type ToolCallDecision,
  type ToolCallFailure,
  toolCallFailureOf,
  toolCallNoticeOf,
  toolGatewayUnreachable,
  toolServerOffNoticeOf,
  webSearchAnswerOf,
  webSearchFailedOf,
  webSearchMilliseconds,
  webSearchNotRun,
  webSearchOverBudget,
  webSearchPath,
  webSearchQueryOf,
  webSearchRequestOf,
  webSearchTool,
  webSearchUnavailable,
  webToolsPath,
} from '@spyria/conversation/server'
import type { Database } from '@spyria/db/postgres'
import { schema } from '@spyria/db/zero'
import {
  type ChatId,
  githubServerName,
  isConnectionRefused,
  isReadOnlyGitHubTool,
  log,
  type MemberId,
  soleRequestedModelOf,
  toolNamePartsOf,
  withRetries,
} from '@spyria/kernel'
import {
  type createLlmGateway,
  createMemberKeyReader,
  createModelGuard,
  createToolCallAccess,
} from '@spyria/profile/server'
import type { ConnectedHost } from '@spyria/runtime/server'
import { createBudgetGuard } from '@spyria/usage/server'
import type { AgentBridge } from './agent-bridge/bridge.ts'
import type { RateLimiter } from './rate-limits.ts'
import { traceHeadersOf, withSpan } from './telemetry.ts'
import { toolListChangesOf } from './tool-list-changes.ts'

export type RelayFrame = { sid?: unknown; method?: unknown; path?: unknown; headers?: unknown; body?: unknown }
type Send = (frame: object) => void
type ToolResult = { content?: { text?: string }[]; isError?: boolean }
type ToolCallStatus = 'succeeded' | 'failed' | 'refused'
type ModelCallTurn = Exclude<
  Awaited<ReturnType<ReturnType<AgentBridge['forDatabase']>['modelCallTurn']>>,
  false | undefined | null
>

const forwardedHeaders = [
  'content-type',
  'accept',
  'user-agent',
  'anthropic-version',
  'anthropic-beta',
  'originator',
  'x-codex-beta-features',
  'x-codex-turn-metadata',
]
const toolHeaders = [...forwardedHeaders, 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']
const answeredHeaders = ['content-type', 'x-request-id', 'mcp-session-id']
const headTimeoutMilliseconds = 300_000
const toolStreamHeartbeatMilliseconds = 15_000
const toolListChanged = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' }
const unreachable = { error: { message: 'The model gateway is unreachable', type: 'gateway_unavailable' } }
const refusalOf = (message: string) => ({ error: { message, type: 'spyria_refused' } })
const routerPath = '/mcp/router'
const spyriaServerInfoOf = (name: string) => ({ capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } })
type RouterCall = {
  id?: unknown
  method?: string
  params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> }
}

const methodNotFound = { error: { code: -32601, message: 'Method not found' } }
const toolErrorOf = (text: string) => ({ result: { content: [{ type: 'text', text }], isError: true } })
const picked = (headers: Iterable<[string, string]>, names: string[]) =>
  Object.fromEntries([...headers].filter(([name]) => names.includes(name.toLowerCase())))
const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
const relayOrigin = 'http://relay.invalid'
const relayPathOf = (path: string) => {
  const url = URL.parse(path, relayOrigin)
  const isNormalized = url?.origin === relayOrigin && `${url.pathname}${url.search}` === path
  return isNormalized && !/%2e|%2f|%5c/i.test(url.pathname) ? path : ''
}
const modelCallPaths = ['/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens']
const isModelCallPath = (path: string) => modelCallPaths.includes(path.split('?')[0] ?? '')
const modelOf = (body: string) => (jsonOf(body) as { model?: unknown } | undefined)?.model?.toString()
const carriesToolsOf = (body: string) => {
  const { tools } = (jsonOf(body) ?? {}) as { tools?: unknown }
  return Array.isArray(tools) && tools.length > 0
}
const anthropicPathPrefix = '/v1/messages'
const usagePatterns = {
  'gen_ai.usage.input_tokens': /"(?:input_tokens|prompt_tokens)"\s*:\s*(\d+)/g,
  'gen_ai.usage.output_tokens': /"(?:output_tokens|completion_tokens)"\s*:\s*(\d+)/g,
  'gen_ai.usage.cache_read.input_tokens': /"cache_read_input_tokens"\s*:\s*(\d+)/g,
  'gen_ai.usage.cache_creation.input_tokens': /"cache_creation_input_tokens"\s*:\s*(\d+)/g,
}

const usageCarryCharacters = 64

export const createUsageReader = () => {
  let carry = ''
  const usage: Record<string, number> = {}
  return {
    usage,
    read: (text: string) => {
      const scanned = carry + text
      carry = scanned.slice(-usageCarryCharacters)
      if (!scanned.includes('_tokens')) return
      for (const [name, pattern] of Object.entries(usagePatterns))
        for (const match of scanned.matchAll(pattern)) usage[name] = Number(match[1])
    },
  }
}

export const contextTokensOf = (usage: Record<string, number>) =>
  Object.keys(usagePatterns).reduce((total, name) => total + (usage[name] ?? 0), 0)

export const createModelCallRelay = ({
  llmGateway,
  gatewayUrlOf = () => llmGateway.url,
  agentBridge,
  providerHeadersOf,
  limit,
}: {
  llmGateway: ReturnType<typeof createLlmGateway>
  gatewayUrlOf?: (database: Database) => string
  agentBridge: () => AgentBridge
  providerHeadersOf?: (database: Database, chat: AgentChat) => Record<string, string>
  limit: RateLimiter
}) => {
  const accessByDatabase = new Map<Database, ReturnType<typeof accessOf>>()
  const accessOf = (database: Database) => {
    const transact: Parameters<typeof createMemberKeyReader>[0] = (work) =>
      zeroDrizzle(schema, database).transaction(work)
    return {
      keyOf: createMemberKeyReader(transact, llmGateway),
      usedUpBudgetOf: createBudgetGuard(transact),
      isModelAllowed: createModelGuard(transact),
      tools: createToolCallAccess(transact, llmGateway),
    }
  }
  const databaseAccess = (database: Database) => {
    const access = accessByDatabase.get(database) ?? accessOf(database)
    accessByDatabase.set(database, access)
    return access
  }
  return async (database: Database, host: ConnectedHost, frame: RelayFrame, send: Send, signal: AbortSignal) => {
    const sid = frame.sid
    const logToolCallFailure = (chatId: string, error: unknown) =>
      log.error({
        event: 'tool_call.record_failed',
        body: 'Recording a tool call failed',
        attributes: { 'workspace.id': host.workspaceId, 'chat.id': chatId },
        error,
      })
    const answer = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      send({ type: 'gw_head', sid, status, headers: { 'content-type': 'application/json', ...headers } })
      if (body !== undefined) send({ type: 'gw_chunk', sid, data: JSON.stringify(body) })
      send({ type: 'gw_end', sid })
    }
    const answerRpc = (id: unknown, outcome: object, headers?: Record<string, string>) =>
      answer(200, { jsonrpc: '2.0', id, ...outcome }, headers)
    const stream = async (
      response: Response,
      failedText?: (text: string) => Promise<unknown>,
      read?: (text: string) => void,
    ) => {
      send({ type: 'gw_head', sid, status: response.status, headers: picked(response.headers, answeredHeaders) })
      try {
        if (failedText) {
          const text = await response.text()
          await failedText(text)
          send({ type: 'gw_chunk', sid, data: text })
        } else {
          const decoder = new TextDecoder()
          for await (const chunk of response.body ?? []) {
            const data = decoder.decode(chunk, { stream: true })
            read?.(data)
            send({ type: 'gw_chunk', sid, data })
          }
        }
        send({ type: 'gw_end', sid })
      } catch {
        send({ type: 'gw_error', sid })
      }
    }
    const answerToolListChanges = async (chatId: ChatId) => {
      const event = (data: string) => send({ type: 'gw_chunk', sid, data })
      send({ type: 'gw_head', sid, status: 200, headers: { 'content-type': 'text/event-stream' } })
      const stopWatching = toolListChangesOf(database).watchToolLists(host.workspaceId, chatId, () =>
        event(`event: message\ndata: ${JSON.stringify(toolListChanged)}\n\n`),
      )
      const heartbeat = setInterval(() => event(': ping\n\n'), toolStreamHeartbeatMilliseconds)
      await new Promise((closed) =>
        signal.aborted ? closed(undefined) : signal.addEventListener('abort', closed, { once: true }),
      )
      stopWatching()
      clearInterval(heartbeat)
    }
    const path = relayPathOf(String(frame.path ?? ''))
    const method = String(frame.method ?? 'POST')
    const isToolPath = path === '/mcp' || path.startsWith('/mcp?')
    if (
      ![routerPath, githubToolsPath, webToolsPath, spyriaToolsPath].includes(path) &&
      !isModelCallPath(path) &&
      !isToolPath
    )
      return answer(404, { error: { message: 'Not found', type: 'not_found' } })
    const headers = Object.entries((frame.headers ?? {}) as Record<string, string>)
    const { authorization, 'x-api-key': apiKey } = picked(headers, ['authorization', 'x-api-key'])
    const token = String(authorization ?? apiKey ?? '').replace(/^Bearer /i, '')
    const handlers = agentBridge().forDatabase(database)
    const body = typeof frame.body === 'string' ? frame.body : ''
    const billedHeadersOf = (turn: ModelCallTurn, virtualKey: string) => ({
      ...traceHeadersOf(),
      authorization: `Bearer ${virtualKey}`,
      'x-bf-dim-chat': turn.chat.chatId,
      'x-bf-dim-prompter': turn.prompterId,
      'x-bf-dim-owner': turn.ownerId ?? '',
      'x-bf-dim-workspace': host.workspaceId,
      'x-bf-dim-turn': turn.promptId,
      'x-bf-dim-session': turn.sessionId ?? '',
      'x-bf-mcp-include-clients': '',
      ...(turn.delegationId && { 'x-bf-dim-role': 'delegate', 'x-bf-dim-delegation': turn.delegationId }),
      ...providerHeadersOf?.(database, turn.chat),
    })
    const answerSpyriaServer = (
      rpc: RouterCall | undefined,
      name: string,
      tools: readonly object[],
      instructions?: string,
    ) => {
      if (method !== 'POST') return answer(method === 'DELETE' ? 200 : 405, undefined)
      if (rpc?.id === undefined) return answer(202, undefined)
      const reply = (result: object, replyHeaders?: Record<string, string>) =>
        answerRpc(rpc.id, { result }, replyHeaders)
      if (rpc.method === 'initialize')
        return reply(
          {
            protocolVersion: rpc.params?.protocolVersion ?? '2025-06-18',
            ...spyriaServerInfoOf(name),
            ...(instructions && { instructions }),
          },
          { 'mcp-session-id': crypto.randomUUID() },
        )
      if (rpc.method === 'ping') return reply({})
      if (rpc.method === 'tools/list') return reply({ tools })
      return answerRpc(rpc.id, methodNotFound)
    }

    if (path === routerPath || path === githubToolsPath) {
      if (method !== 'POST') return answer(method === 'DELETE' ? 200 : 405, undefined)
      const isRouter = path === routerPath
      const turn = token && isRouter ? await handlers.modelCallTurn(host, token) : undefined
      const runtime = turn ?? (token ? await handlers.toolCallTurn(host, token) : undefined)
      if (!runtime || ('delegationId' in runtime && runtime.delegationId))
        return answer(401, refusalOf('This runtime has no chat owner'))
      const rpc = jsonOf(body) as RouterCall | undefined
      if (rpc?.id === undefined) return answer(202, undefined)
      const reply = (result: object, replyHeaders?: Record<string, string>) =>
        answerRpc(rpc.id, { result }, replyHeaders)
      if (rpc.method !== 'tools/call')
        return isRouter
          ? answerSpyriaServer(rpc, 'spyria-router', routerTools)
          : answerSpyriaServer(rpc, 'spyria-github', githubToolDefinitions, githubToolsInstructions)
      if (!isRouter && 'ownerName' in runtime && runtime.prompterId && runtime.ownerId) {
        const { chat, prompterId, ownerId } = runtime
        const toolName = String(rpc.params?.name ?? '')
        const calledAt = new Date()
        const { refusal, decision, decidedBy } = await handlers.authorizeToolCall(
          {
            turn: runtime,
            tool: toolName,
            serverName: githubServerName,
            toolArguments: rpc.params?.arguments,
            signal,
          },
          {
            policyOf: (prompter) => handlers.githubToolPolicy({ chat, memberId: prompter, toolName }),
            alwaysAllow: (answerer) =>
              databaseAccess(database).tools.alwaysAllowGitHubTool(host.workspaceId, answerer, toolName),
          },
        )
        const { isRefused, text, status } = refusal
          ? ({ isRefused: true, text: refusal, status: 'refused' } as const)
          : await handlers
              .callGitHubTool({ chat, memberId: prompterId, name: toolName, input: rpc.params?.arguments })
              .then((outcome) => ({ ...outcome, status: outcome.isRefused ? 'refused' : 'succeeded' }) as const)
              .catch((error: unknown) => {
                log.error({
                  event: 'github_tool.failed',
                  body: 'A GitHub tool call failed',
                  attributes: { 'workspace.id': host.workspaceId, 'chat.id': chat.chatId, 'tool.name': toolName },
                  error,
                })
                return { isRefused: true, text: `${toolName} failed`, status: 'failed' } as const
              })
        await handlers
          .recordToolCall(host.workspaceId, {
            chatId: chat.chatId,
            prompterId,
            ownerId,
            server: 'github',
            tool: toolName,
            readOnly: isReadOnlyGitHubTool(toolName),
            decision,
            decidedBy,
            status,
            calledAt,
          })
          .catch((error) => logToolCallFailure(chat.chatId, error))
        return reply({ content: [{ type: 'text', text }], isError: isRefused })
      }
      if (!turn) return answerRpc(rpc.id, toolErrorOf('This runtime has no active turn'))
      const { task, effort, model, taskId, cancel } = rpc.params?.arguments ?? {}
      const toolName = rpc.params?.name
      const { text, isError } =
        toolName === awaitTaskTool.name
          ? await handlers.awaitTask({ chat: turn.chat, turn, taskId })
          : toolName === checkTaskTool.name
            ? await handlers.checkTask({ chat: turn.chat, turn, taskId, cancel })
            : await handlers.delegate({ chat: turn.chat, turn, task: String(task ?? ''), effort, model })
      return reply({ content: [{ type: 'text', text }], isError })
    }
    const { keyOf, usedUpBudgetOf, isModelAllowed, tools } = databaseAccess(database)

    const searchWeb = async (
      turn: ModelCallTurn,
      input: unknown,
    ): Promise<{ text: string; status: ToolCallStatus }> => {
      const query = webSearchQueryOf(input)
      if (typeof query !== 'string') return { text: query.refusal, status: 'refused' }
      if (await usedUpBudgetOf(host.workspaceId, turn.prompterId))
        return { text: webSearchOverBudget, status: 'refused' }
      const model = await handlers.webSearchModel(turn.chat, turn.prompterId)
      if (!model || !(await isModelAllowed(host.workspaceId, turn.prompterId, model)))
        return { text: webSearchUnavailable, status: 'refused' }
      const virtualKey = await keyOf(host.workspaceId, turn.prompterId).catch(() => null)
      if (!virtualKey) return { text: webSearchFailedOf(unreachable.error.message), status: 'failed' }
      const response = await fetch(`${gatewayUrlOf(database)}${webSearchPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...billedHeadersOf(turn, virtualKey) },
        body: JSON.stringify(webSearchRequestOf(model, query)),
        signal: AbortSignal.any([signal, AbortSignal.timeout(webSearchMilliseconds)]),
      }).catch(() => undefined)
      const answered = jsonOf((await response?.text().catch(() => '')) ?? '') as { error?: { message?: unknown } }
      if (!response?.ok) {
        const reason = response ? answered?.error?.message : unreachable.error.message
        return { text: webSearchFailedOf(typeof reason === 'string' ? reason : undefined), status: 'failed' }
      }
      const text = webSearchAnswerOf(answered)
      return text ? { text, status: 'succeeded' } : { text: webSearchNotRun, status: 'failed' }
    }

    if (path === webToolsPath) {
      if (method !== 'POST') return answer(method === 'DELETE' ? 200 : 405, undefined)
      const turn = token ? await handlers.modelCallTurn(host, token) : undefined
      const runtime = turn ?? (token ? await handlers.toolCallTurn(host, token) : undefined)
      if (!runtime) return answer(401, refusalOf('This runtime has no chat owner'))
      const rpc = jsonOf(body) as RouterCall | undefined
      if (rpc?.method !== 'tools/call' || rpc.id === undefined)
        return answerSpyriaServer(rpc, 'spyria-web', [webSearchTool])
      if (!turn) return answerRpc(rpc.id, toolErrorOf('This runtime has no active turn'))
      if (rpc.params?.name !== webSearchTool.name) return answerRpc(rpc.id, toolErrorOf('Unknown tool'))
      const calledAt = new Date()
      const { text, status } = await withSpan(
        'execute_tool web_search',
        { 'workspace.id': host.workspaceId, 'chat.id': turn.chat.chatId, 'turn.id': turn.promptId },
        () => searchWeb(turn, rpc.params?.arguments),
        agentBridge().turnContextOf(host.workspaceId, turn.promptId),
      )
      if (turn.ownerId)
        await handlers
          .recordToolCall(host.workspaceId, {
            chatId: turn.chat.chatId,
            prompterId: turn.prompterId,
            ownerId: turn.ownerId,
            server: 'spyria',
            tool: webSearchTool.name,
            readOnly: true,
            decision: 'not_needed',
            decidedBy: null,
            status,
            calledAt,
          })
          .catch((error) => logToolCallFailure(turn.chat.chatId, error))
      return answerRpc(rpc.id, { result: { content: [{ type: 'text', text }], isError: status !== 'succeeded' } })
    }

    if (path === spyriaToolsPath) {
      const turn = token ? await handlers.toolCallTurn(host, token) : undefined
      if (!turn) return answer(401, refusalOf('This runtime has no chat owner'))
      const rpc = jsonOf(body) as RouterCall | undefined
      if (Array.isArray(rpc)) return answerRpc(null, methodNotFound)
      const devLoop = turn.delegationId ? { tools: [], instructions: '' } : await handlers.devLoopToolsOf(turn.chat)
      if (rpc?.method !== 'tools/call' || rpc.id === undefined)
        return answerSpyriaServer(
          rpc,
          'spyria',
          [...spyriaTools, ...devLoop.tools],
          [spyriaCommandInstructions, devLoop.instructions].filter(Boolean).join(' '),
        )
      const { chat, prompterId, ownerId, promptId } = turn
      if (!prompterId) return answerRpc(rpc.id, toolErrorOf('This runtime has no active turn'))
      const toolName = String(rpc.params?.name ?? '')
      const isDevLoopCall = devLoop.tools.some((tool) => tool.name === toolName)
      if (!isSpyriaTool(toolName) && !isDevLoopCall) return answerRpc(rpc.id, toolErrorOf('Unknown tool'))
      const calledAt = new Date()
      const input = rpc.params?.arguments
      const { isRefused, text, image, status, decision, decidedBy } = await (isDevLoopCall
        ? handlers.callDevLoopTool({ chat, memberId: prompterId, name: toolName, input })
        : handlers.callSpyriaTool({
            chat,
            memberId: prompterId,
            promptId,
            name: toolName,
            input,
            signal,
            limitMessage: () => limit('messages', { workspaceId: host.workspaceId, userId: prompterId }),
          })
      )
        .then(
          (outcome) =>
            ({
              image: undefined,
              decision: undefined,
              decidedBy: undefined,
              ...outcome,
              status: outcome.isRefused ? 'refused' : 'succeeded',
            }) as const,
        )
        .catch((error: unknown) => {
          log.error({
            event: 'spyria_tool.failed',
            body: 'A Spyria tool call failed',
            attributes: { 'workspace.id': host.workspaceId, 'chat.id': chat.chatId, 'tool.name': toolName },
            error,
          })
          return {
            isRefused: true,
            text: `${toolName} failed`,
            image: undefined,
            decision: undefined,
            decidedBy: undefined,
            status: 'failed' as const,
          }
        })
      await handlers
        .recordToolCall(host.workspaceId, {
          chatId: chat.chatId,
          prompterId,
          ownerId,
          server: 'spyria',
          tool: toolName,
          readOnly: isReadOnlySpyriaTool(toolName) || null,
          decision: decision ?? 'not_needed',
          decidedBy: decidedBy ?? null,
          status,
          calledAt,
        })
        .catch((error) => logToolCallFailure(chat.chatId, error))
      const content = [
        { type: 'text', text },
        ...(image ? [{ type: 'image', data: image, mimeType: 'image/jpeg' }] : []),
      ]
      return answerRpc(rpc.id, { result: { content, isError: isRefused } })
    }
    const isAnthropicPath = path.startsWith(anthropicPathPrefix)
    const isTokenCount = path.startsWith(`${anthropicPathPrefix}/count_tokens`)
    const gatewayCall = (callHeaders: Record<string, string>, timeoutSignal: AbortSignal) =>
      fetch(`${gatewayUrlOf(database)}${isAnthropicPath ? '/anthropic' : ''}${path}`, {
        method,
        headers: callHeaders,
        body: method === 'GET' || method === 'DELETE' ? undefined : body,
        signal: AbortSignal.any([signal, timeoutSignal]),
      })

    if (isToolPath) {
      const turn = token ? await handlers.toolCallTurn(host, token) : undefined
      if (!turn) return answer(401, refusalOf('This runtime has no chat owner'))
      if (method === 'GET') return answerToolListChanges(turn.chat.chatId)
      const rpc = jsonOf(body) as RouterCall | undefined
      const isToolCall = rpc?.method === 'tools/call'
      const toolName = String(rpc?.params?.name ?? '')
      const { server, tool } = toolNamePartsOf(toolName)
      const { ownerId, prompterId, ownerName, prompterName, toolServersOff } = turn
      const accountId = prompterId ?? ownerId
      const serverName = isToolCall
        ? await tools.serverNameOf(host.workspaceId, ownerId, server).catch(() => server)
        : server
      const call = {
        readOnly: null as boolean | null,
        status: 'refused' as ToolCallStatus,
        decision: 'not_needed' as ToolCallDecision,
        decidedBy: null as MemberId | null,
        calledAt: new Date(),
      }
      const toolError = (text: string) => answerRpc(rpc?.id, toolErrorOf(text))
      const noticeOf = (failure: ToolCallFailure, isReconnect = false) =>
        toolCallNoticeOf(failure, { memberName: prompterName ?? ownerName, server: serverName, isReconnect })
      if (isToolCall && !prompterId) return toolError('This runtime has no active turn')
      const isGuestTurn = guestPrompterOf(turn) !== null
      if (method === 'POST' && (Array.isArray(rpc) || (isGuestTurn && !isGuestToolMethod(rpc))))
        return answerRpc(rpc?.id ?? null, methodNotFound)
      const isGuestCall = isToolCall && isGuestTurn
      try {
        const switched =
          toolServersOff.length > 0 && (isToolCall || rpc?.method === 'tools/list')
            ? switchedToolServersOf(await tools.catalogueServersOf(host.workspaceId, accountId), toolServersOff)
            : undefined
        if (isToolCall && switched?.off.includes(server)) return toolError(toolServerOffNoticeOf(serverName))
        const virtualKey = await tools.keyOf(host.workspaceId, accountId).then(
          (key) => key ?? undefined,
          () => null,
        )
        const noTools = () => answerSpyriaServer(rpc, 'spyria-tools', [])
        if (rpc?.method === 'tools/list')
          toolListChangesOf(database).recordToolListing(host.workspaceId, turn.chat.chatId, accountId)
        if (virtualKey === null) return isToolCall ? toolError(toolGatewayUnreachable) : noTools()
        if (!virtualKey) return isToolCall ? toolError(noticeOf('needs_connection')) : noTools()
        if (rpc?.method === 'initialize')
          await tools.grantMemberTools(host.workspaceId, accountId).catch(() => undefined)
        const includedServers = isGuestCall ? [server] : switched?.on
        if (rpc?.method === 'tools/list' && includedServers?.length === 0) return noTools()
        const callHeaders = {
          ...picked(headers, toolHeaders),
          authorization: `Bearer ${virtualKey}`,
          'x-bf-dim-chat': turn.chat.chatId,
          'x-bf-dim-prompter': prompterId ?? '',
          'x-bf-dim-owner': ownerId,
          'x-bf-dim-workspace': host.workspaceId,
          ...(includedServers && { 'x-bf-mcp-include-clients': includedServers.join(',') }),
        }
        if (isToolCall) {
          const { refusal, ...authorization } = await handlers.authorizeToolCall(
            { turn, tool, serverName, toolArguments: rpc?.params?.arguments, signal },
            {
              policyOf: (prompter) => tools.toolCallPolicy(host.workspaceId, ownerId, prompter, toolName),
              alwaysAllow: (answerer) => tools.alwaysAllowCatalogueTool(host.workspaceId, answerer, toolName),
            },
          )
          Object.assign(call, authorization)
          if (refusal) return toolError(refusal)
        }
        call.status = 'failed'
        let response: Response
        try {
          response = await gatewayCall(callHeaders, AbortSignal.timeout(headTimeoutMilliseconds))
        } catch {
          if (signal.aborted) return
          return isToolCall ? toolError(toolGatewayUnreachable) : noTools()
        }
        if (!isToolCall && response.status >= 500) return noTools()
        if (!isToolCall) return stream(response)
        if (!response.ok) return toolError(toolGatewayUnreachable)
        call.status = 'succeeded'
        if (!response.headers.get('content-type')?.includes('application/json')) return stream(response)
        const result = (jsonOf(await response.text()) as { result?: ToolResult })?.result
        const text = result?.content?.map((part) => part.text ?? '').join('') ?? ''
        if (result?.isError) call.status = 'failed'
        const failure = result?.isError ? toolCallFailureOf(text) : undefined
        if (!failure) return answerRpc(rpc?.id, { result })
        const isReconnect =
          failure === 'needs_connection' && (await tools.flagToolConnection(host.workspaceId, accountId, server))
        return toolError(noticeOf(failure, isReconnect))
      } finally {
        if (isToolCall && prompterId)
          await handlers
            .recordToolCall(host.workspaceId, {
              chatId: turn.chat.chatId,
              prompterId,
              ownerId,
              server,
              tool,
              ...call,
            })
            .catch((error) => logToolCallFailure(turn.chat.chatId, error))
      }
    }

    const turn = token ? await handlers.modelCallTurn(host, token) : undefined
    if (!turn) return answer(401, refusalOf('This runtime has no active turn'))
    const model = modelOf(body)
    const isAgentCall = carriesToolsOf(body)
    const startedAt = performance.now()
    const usageReader = createUsageReader()
    const callAttributes = {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': isAnthropicPath ? 'anthropic' : model?.split('/')[0],
      'gen_ai.request.model': model,
      'workspace.id': host.workspaceId,
      'chat.id': turn.chat.chatId,
      'turn.id': turn.promptId,
    }
    const answered = (status: number, answerBody: unknown) => {
      answer(status, answerBody)
      return { status }
    }
    const relayed = async (): Promise<{ status?: number; isUnexplained?: boolean; gatewayRequestId?: string }> => {
      const record = (failure: ModelCallFailure) => handlers.recordModelCallFailure({ ...turn, model, failure })
      const usedUpBudget = isTokenCount ? null : await usedUpBudgetOf(host.workspaceId, turn.prompterId)
      if (usedUpBudget) return answered(402, refusalOf(await record({ reached: 'over_budget', period: usedUpBudget })))
      if (!(await isModelAllowed(host.workspaceId, turn.prompterId, soleRequestedModelOf(jsonOf(body)))))
        return answered(
          403,
          refusalOf(
            isTokenCount ? modelNotAllowedNoticeOf(publicModelNameOf(model)) : await record({ reached: 'not_allowed' }),
          ),
        )
      const virtualKey = await keyOf(host.workspaceId, turn.prompterId).catch(() => null)
      if (virtualKey === null) {
        await record({ reached: 'unreachable' })
        return answered(502, unreachable)
      }
      if (!virtualKey) return answered(401, refusalOf(await record({ reached: 'refused' })))
      const headTimeout = new AbortController()
      const timer = setTimeout(() => headTimeout.abort(), headTimeoutMilliseconds)
      let response: Response
      try {
        const modelCall = () =>
          gatewayCall(
            { ...picked(headers, forwardedHeaders), ...billedHeadersOf(turn, virtualKey) },
            headTimeout.signal,
          )
        response = await withRetries(modelCall, {
          attempts: 2,
          timeoutMilliseconds: headTimeoutMilliseconds,
          isRetried: (outcome) => 'error' in outcome && isConnectionRefused(outcome.error),
        })
      } catch {
        if (signal.aborted) return {}
        if (!isTokenCount) await record({ reached: headTimeout.signal.aborted ? 'timeout' : 'unreachable' })
        return answered(502, unreachable)
      } finally {
        clearTimeout(timer)
      }
      let isUnexplained = false
      await stream(
        response,
        response.ok || isTokenCount
          ? undefined
          : async (text) => {
              const notice = await record({ reached: 'answered', status: response.status, body: jsonOf(text) })
              isUnexplained = notice === genericModelCallNoticeOf(response.status)
            },
        usageReader.read,
      )
      return {
        status: response.status,
        isUnexplained,
        gatewayRequestId: response.headers.get('x-request-id') ?? undefined,
      }
    }
    return withSpan(
      `chat ${model ?? 'unknown'}`,
      callAttributes,
      async (span) => {
        const { status, isUnexplained, gatewayRequestId } = await relayed()
        const contextTokens = contextTokensOf(usageReader.usage)
        if (
          status !== undefined &&
          status < 400 &&
          isAgentCall &&
          !isTokenCount &&
          !turn.delegationId &&
          contextTokens > 0
        )
          await handlers.recordContextSize({ chat: turn.chat, model, tokens: contextTokens }).catch((error) =>
            log.error({
              event: 'context_size.record_failed',
              body: 'Recording the context size failed',
              attributes: { 'workspace.id': host.workspaceId, 'chat.id': turn.chat.chatId },
              error,
            }),
          )
        const attributes = {
          ...callAttributes,
          ...usageReader.usage,
          'http.response.status_code': status,
          'gateway.request.id': gatewayRequestId,
        }
        span.setAttributes(Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined)))
        log[isUnexplained ? 'error' : status === undefined || status < 400 ? 'info' : 'warn']({
          event: 'gen_ai.call',
          body: isUnexplained ? 'A model call failed without a known cause' : 'Model call relayed',
          attributes: { ...attributes, duration_ms: Math.round(performance.now() - startedAt) },
        })
      },
      agentBridge().turnContextOf(host.workspaceId, turn.promptId),
    )
  }
}

export type ModelCallRelay = ReturnType<typeof createModelCallRelay>
