import { timingSafeEqual } from 'node:crypto'
import type { ServerWebSocket } from 'bun'
import {
  AcpError,
  type AdapterConnection,
  type AdapterRequest,
  connectAdapter,
  internalError,
  type Json,
  liveOutputCharacters,
  unspawnedConnection,
} from './acp.ts'
import {
  noPromptCapabilities,
  type PromptBlock,
  type PromptCapabilities,
  promptBlocksOf,
  promptCapabilitiesOf,
  saveAttachment,
} from './attachments.ts'
import {
  checkOut,
  headOf,
  lastLinesOf,
  type Preparation,
  type Prepared,
  prepare,
  type Repository,
  runCommand,
} from './checkout.ts'
import { createChecksRunner } from './checks.ts'
import { asksToRunACommand } from './command-request.ts'
import { createDownloads } from './downloads.ts'
import { outputTailOf } from './output-tail.ts'
import { connectPi } from './pi.ts'
import { agentProtocolVersion, agentVersion } from './protocol.ts'
import { redacted } from './redaction.ts'
import { removeAbandonedRefreshLock } from './refresh-lock.ts'
import { createScreenshotTaker } from './screenshots.ts'
import { contextOf, log, withSpan } from './telemetry.ts'
import { emptySetupFiles, packageCacheEnvironmentOf, setupFilesOf, toolEnvironmentOf } from './tool-environment.ts'
import {
  bundleOf,
  changesOf,
  commitLogOf,
  fetchOf,
  fileOf,
  mediaOf,
  mergeOf,
  pushedOf,
  repositoryCopyOf,
  startBranchOf,
  statusOf,
  treeOf,
} from './workspace.ts'

type Status = 'starting' | 'idle' | 'running' | 'finished' | 'error'
type AgentEvent = { id: string; seq: number; timestamp: string; completed: boolean; update: Json }
type BufferedEvent = { seq: number; frame: string; bytes: number }
type SocketData = { conversationId: string; after: number; isAuthenticated: boolean }
type Answer = {
  answers?: Record<string, string | string[]>
  free?: Record<string, string>
  approve?: boolean
  answeredBy?: string
}
type PendingQuestion = PromiseWithResolvers<Json> & {
  requestId: number | string
  update: Json
  resultOf: (answer: Answer) => Json | undefined
  cancelled: Json
}
type FormChoice = { const?: string; title?: string; description?: string }
type FormField = Partial<Record<'title' | 'description', string>> & {
  type?: string
  oneOf?: FormChoice[]
  items?: { anyOf?: FormChoice[] }
}
type FormShape = { free: string; header: 'title' | 'description'; text: 'title' | 'description'; none?: string }
type Conversation = {
  id: string
  launch: Launch
  connection: AdapterConnection
  isReloading: boolean
  status: Status
  failure?: string
  sessionId?: string
  isSub: boolean
  cwd: string
  workspace?: AgentEvent
  questions: Map<string, PendingQuestion>
  configOptions: Json[]
  promptCapabilities: PromptCapabilities
  canSteer: boolean
  events: BufferedEvent[]
  bufferedBytes: number
  lastSeq: number
  toolCalls: Map<string, ToolCallState>
  turnEnds: Map<string, Json | undefined>
  promptsInFlight: number
  sockets: Set<ServerWebSocket<SocketData>>
  started: Promise<void>
  isSettingUp: boolean
  startWaiters: Map<string, () => void>
  lastTurn: Promise<void>
  running?: RunningTurn
}
type RunningTurn = {
  promptId?: string
  joinedPromptIds: string[]
  steeredPromptIds: Set<string>
  promptSent: PromiseWithResolvers<void>
}
type SteeringMeta = { steering?: { supported?: unknown } }
type ToolCallState = { call: Json; isAnnounced: boolean; output: string }
type TerminalMeta = {
  terminal_output?: { data?: unknown }
  terminal_output_delta?: { data?: unknown }
  terminal_exit?: { exit_code?: unknown }
}
type ModelChoice = { model?: string; thoughtLevel?: string }
type PreparationOutcome =
  | { state: 'ready'; branch?: string; isRestored?: boolean; isSetUp: boolean }
  | { state: 'failed'; failure: string }
type Preparing = {
  done: Promise<Prepared & { setupCommand?: string; isSetUp: boolean }>
  outcome?: PreparationOutcome
  isClaimed: boolean
}
type Launch = {
  id?: string
  agent?: {
    acp_command?: unknown
    adapter?: string
    mcp_config?: Record<string, { url: string; headers?: Record<string, string> }>
    acp_resume_session_id?: string
    acp_model?: string
    acp_thought_level?: string
  }
  secrets?: Record<string, { value?: string }>
  workspace?: { working_dir?: string }
  repository?: Repository
  parent_conversation_id?: string
}

const inheritedEnvironment = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'CLAUDE_CODE_EXECUTABLE', 'CODEX_PATH']
const permissiveModes = ['bypassPermissions', 'agent-full-access']
export const formShapes: Record<'claude-code' | 'codex', FormShape> = {
  'claude-code': { free: '_custom', header: 'title', text: 'description' },
  codex: { free: '_note', header: 'description', text: 'title', none: 'None of the above' },
}
const subAnswerText = 'No member is available; decide yourself and state your assumption.'
const terminalToolStatuses = ['completed', 'failed']
const keptCommandOutputCharacters = 1_000_000
const conversationRoute =
  /^\/api\/conversations\/([\w-]+)(?:\/(events|joins|attachments|attachment_pieces|interrupt|restart|switch_acp_model)|\/questions\/([\w-]+))?$/
const socketRoute = /^\/sockets\/events\/([\w-]+)$/
const workspaceRoute = /^\/api\/workspace\/(tree|file|media|chunk|changes|commits|status|checks)$/
const branchReads = { changes: changesOf, commits: commitLogOf, status: statusOf }
const workspaceActions = { bundle: bundleOf, fetch: fetchOf, merge: mergeOf, branch: startBranchOf, pushed: pushedOf }
const workspaceActionRoute =
  /^\/api\/workspace\/(bundle|fetch|merge|branch|pushed|repository|screenshot|checks|download|forget)$/
const setupToolCallId = 'spyria-setup'
const setupCallOf = (command: string) => ({ toolCallId: setupToolCallId, title: command, kind: 'execute' })
const setupStartOf = (command: string) => ({
  sessionUpdate: 'tool_call',
  ...setupCallOf(command),
  status: 'in_progress',
})
const conversationIdPattern = /^[\w-]{1,64}$/
const exitedUnexpectedly = /exited unexpectedly/i
const restartedNotice = 'The agent restarted; send your message again'
const restartCallToAction = 'If it happens again, restart the session'
const errorSummaryCharacters = 300
const adapterCloseWaitMilliseconds = 2_000

const inheritedEnvironmentOf = (): Record<string, string> =>
  Object.fromEntries(inheritedEnvironment.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])))
const lockFreeReadEnvironmentOf = () => ({ ...inheritedEnvironmentOf(), GIT_OPTIONAL_LOCKS: '0' })

const secretEnvironmentOf = (secrets: Launch['secrets']) =>
  Object.fromEntries(Object.entries(secrets ?? {}).map(([name, secret]) => [name, String(secret?.value ?? '')]))

const mcpServersOf = (config: NonNullable<Launch['agent']>['mcp_config']) =>
  Object.entries(config ?? {}).map(([name, { url, headers }]) => ({
    type: 'http',
    name,
    url,
    headers: Object.entries(headers ?? {}).map(([header, value]) => ({ name: header, value })),
  }))

const errorUpdateOf = (error: unknown) => ({
  sessionUpdate: 'error',
  message: error instanceof AcpError ? error.message : 'spyria-agent failed',
  ...(error instanceof AcpError && error.code !== undefined && { code: error.code }),
})

const isDeadSession = (error: unknown) =>
  error instanceof AcpError &&
  (error.code === internalError || exitedUnexpectedly.test(`${error.message} ${error.details ?? ''}`))

const secretsOf = ({ secrets }: Launch) => Object.values(secrets ?? {}).map((secret) => String(secret?.value ?? ''))

const errorOutputOf = (conversation: Conversation, connection: AdapterConnection) =>
  connection.errorOutput().map((line) => redacted(line, secretsOf(conversation.launch)))

const lastLineOf = (errorOutput: string[]) =>
  errorOutput
    .map((line) => line.trim())
    .findLast(Boolean)
    ?.slice(0, errorSummaryCharacters)

const withSummary = (message: string, errorOutput: string[]) => {
  const summary = lastLineOf(errorOutput)
  return summary && !asksToRunACommand(summary) ? `${message}. It reported: ${summary}` : message
}

const restartedNoticeOf = (errorOutput: string[]) => {
  const summary = lastLineOf(errorOutput)
  return summary && asksToRunACommand(summary)
    ? `${restartedNotice}. ${restartCallToAction}`
    : withSummary(restartedNotice, errorOutput)
}

const durationOf = (milliseconds: number) =>
  new Intl.NumberFormat('en', { style: 'unit', unit: 'second', unitDisplay: 'long' }).format(milliseconds / 1000)

const currentValueOf = (configOptions: Json[], category: string) =>
  configOptions.find((option) => option.category === category)?.currentValue as string | undefined

const branchOf = async (cwd: string) => {
  try {
    const git = Bun.spawn(['git', '-C', cwd, 'branch', '--show-current'], {
      env: inheritedEnvironmentOf(),
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const branch = (await new Response(git.stdout).text()).trim()
    return (await git.exited) === 0 && branch ? branch : undefined
  } catch {
    return undefined
  }
}

const isLive = (update: Json) =>
  String(update.sessionUpdate).endsWith('_chunk') || String(update.sessionUpdate).startsWith('tool_call')

const definedFieldsOf = (update: Json) =>
  Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined && value !== null))

const hasNoInput = (call: Json) =>
  typeof call.rawInput === 'object' && call.rawInput !== null && Object.keys(call.rawInput).length === 0
const isAwaitingInput = (call: Json) => call.status === 'pending' && hasNoInput(call)

const terminalMetaOf = (update: Json) => (update._meta ?? {}) as TerminalMeta
const outputChunkOf = (update: Json) => {
  const { terminal_output_delta, terminal_output } = terminalMetaOf(update)
  const data = (terminal_output_delta ?? terminal_output)?.data
  return typeof data === 'string' ? data : ''
}
const withTerminalOutput = (call: Json, output: string, exitCode: unknown) => {
  const hasExitCode = typeof exitCode === 'number'
  const canCarryOutput =
    call.rawOutput === undefined ||
    (typeof call.rawOutput === 'object' && call.rawOutput !== null && !Array.isArray(call.rawOutput))
  if ((output === '' && !hasExitCode) || !canCarryOutput) return call
  return {
    ...call,
    rawOutput: {
      ...(hasExitCode && { exit_code: exitCode }),
      ...(call.rawOutput as Json | undefined),
      ...(output !== '' && { formatted_output: output }),
    },
  }
}

const formOf = (params: Json) => {
  const properties = ((params.requestedSchema as Json | undefined)?.properties ?? {}) as Record<string, FormField>
  const ids = Object.keys(properties).filter((id) => properties[id]?.oneOf ?? properties[id]?.items?.anyOf)
  const shape =
    Object.values(formShapes).find(({ free }) => ids.some((id) => `${id}${free}` in properties)) ??
    formShapes['claude-code']
  const questions = ids.map((id) => {
    const field = properties[id] ?? {}
    return definedFieldsOf({
      id,
      header: field[shape.header],
      text: field[shape.text] ?? params.message,
      options: (field.oneOf ?? field.items?.anyOf ?? [])
        .filter((choice) => choice.const !== shape.none)
        .map(({ const: value, title, description }) => definedFieldsOf({ value, label: title ?? value, description })),
      multi: field.type === 'array',
      free: `${id}${shape.free}` in properties,
    })
  })
  return { shape, questions }
}

const formResultOf = (shape: FormShape, questions: Json[], { answers = {}, free = {} }: Answer) => {
  const content = Object.fromEntries(
    questions.flatMap(({ id, free: hasFree }) => {
      const freeText = hasFree ? free[String(id)] : undefined
      const picked = answers[String(id)] ?? (freeText ? shape.none : undefined)
      return [...(picked === undefined ? [] : [[id, picked]]), ...(freeText ? [[`${id}${shape.free}`, freeText]] : [])]
    }),
  )
  return Object.keys(content).length > 0 ? { action: 'accept', content } : { action: 'decline' }
}

const lostEventsFrameOf = (conversationId: string, after: number, firstBufferedSeq: number) => {
  const seq = firstBufferedSeq - 1
  return JSON.stringify({
    id: `${conversationId}:${seq}`,
    seq,
    timestamp: new Date().toISOString(),
    completed: true,
    update: { sessionUpdate: 'events_lost', count: seq - after },
  })
}

export const startAgent = ({
  apiKey,
  port,
  bufferSize = 10_000,
  bufferBytes = 8 * 1024 * 1024,
  authTimeoutMilliseconds = 5_000,
  requestTimeoutMilliseconds = 60_000,
  setupTimeoutMilliseconds = 45 * 60_000,
  workspaceDirectory = '/workspace/project',
  browserDirectory = '/usr/local/lib/spyria/browser',
  homeDirectory = process.env.HOME ?? '/home/spyria',
  packageCacheDirectory = '/var/cache/spyria',
  snapshotDirectory = '/var/lib/spyria/snapshot',
  attachmentsDirectory = '/workspace/attachments',
  repositoriesDirectory = '/workspace/repositories',
  rememberedPromptCount = 50,
}: {
  apiKey: string
  port: number
  bufferSize?: number
  bufferBytes?: number
  authTimeoutMilliseconds?: number
  requestTimeoutMilliseconds?: number
  setupTimeoutMilliseconds?: number
  workspaceDirectory?: string
  browserDirectory?: string
  homeDirectory?: string
  packageCacheDirectory?: string
  snapshotDirectory?: string
  attachmentsDirectory?: string
  repositoriesDirectory?: string
  rememberedPromptCount?: number
}) => {
  const packageCacheEnvironment = packageCacheEnvironmentOf(packageCacheDirectory)
  const checkoutDirectories = { snapshot: snapshotDirectory, home: homeDirectory }
  const toolEnvironmentWith = (secrets: Launch['secrets']) => ({
    ...toolEnvironmentOf({ ...inheritedEnvironmentOf(), ...packageCacheEnvironment }, homeDirectory),
    ...secretEnvironmentOf(secrets),
  })
  const attachmentDirectories = { attachments: attachmentsDirectory, workspace: workspaceDirectory }
  const savingPlaces = { ...attachmentDirectories, uploadedPaths: new Map<string, string>() }
  const downloads = createDownloads(workspaceDirectory, inheritedEnvironmentOf)
  const checksRunner = createChecksRunner({ cwd: workspaceDirectory, environment: () => toolEnvironmentWith({}) })
  const actions = {
    ...workspaceActions,
    repository: (_directory: string, body: object, env: Record<string, string>) =>
      repositoryCopyOf(repositoriesDirectory, body, env),
    screenshot: createScreenshotTaker(browserDirectory),
    checks: async (_directory: string, body: unknown) => checksRunner.start(body),
    download: (_directory: string, body: object) => downloads.prepare(body),
    forget: (_directory: string, body: object) => downloads.forget(body),
  }
  const conversations = new Map<string, Conversation>()
  const timedOutConnections = new WeakMap<AdapterConnection, Promise<AcpError>>()
  const checkouts = new Map<string, ReturnType<typeof checkOut>>()
  const setups = new Map<string, Promise<void>>()
  const runningSetups = new Map<string, string>()
  const rememberPrompt = ({ turnEnds }: Conversation, promptId: string) => {
    turnEnds.set(promptId, undefined)
    for (const oldest of [...turnEnds.keys()].slice(0, -rememberedPromptCount)) turnEnds.delete(oldest)
  }
  let preparation: Preparing | undefined
  const apiKeyBytes = Buffer.from(apiKey)
  const isApiKey = (given: unknown) => {
    const givenBytes = Buffer.from(String(given ?? ''))
    return givenBytes.length === apiKeyBytes.length && timingSafeEqual(givenBytes, apiKeyBytes)
  }

  const emit = (conversation: Conversation, update: Json, completed = !isLive(update)) => {
    const seq = ++conversation.lastSeq
    const event = { id: `${conversation.id}:${seq}`, seq, timestamp: new Date().toISOString(), completed, update }
    const frame = JSON.stringify(event)
    const bytes = Buffer.byteLength(frame)
    conversation.events.push({ seq, frame, bytes })
    conversation.bufferedBytes += bytes
    if (update.sessionUpdate === 'workspace') conversation.workspace = event
    while (
      conversation.events.length > 1 &&
      (conversation.events.length > bufferSize || conversation.bufferedBytes > bufferBytes)
    )
      conversation.bufferedBytes -= conversation.events.shift()?.bytes ?? 0
    for (const socket of conversation.sockets) socket.send(frame)
  }

  const reportWorkspace = async (conversation: Conversation) => {
    if (conversation.isSub) return
    const { cwd } = conversation
    const update = definedFieldsOf({ sessionUpdate: 'workspace', cwd, branch: await branchOf(cwd) })
    if (JSON.stringify(update) !== JSON.stringify(conversation.workspace?.update)) emit(conversation, update, false)
  }

  const fail = (conversation: Conversation, error: unknown) => {
    if (conversation.status === 'error') return
    const update = errorUpdateOf(error)
    conversation.status = 'error'
    conversation.failure = update.message
    emit(conversation, update)
  }

  const timeOut = async (conversation: Conversation, connection: AdapterConnection, method: string) => {
    connection.close()
    await Promise.race([connection.closed, Bun.sleep(adapterCloseWaitMilliseconds)])
    const errorOutput = errorOutputOf(conversation, connection)
    const error = new AcpError(
      withSummary(`The agent did not respond within ${durationOf(requestTimeoutMilliseconds)}`, errorOutput),
    )
    if (conversations.get(conversation.id) !== conversation) return error
    reportAdapterFailure(conversation, errorOutput, error, { 'adapter.unanswered_method': method })
    if (conversation.connection === connection) fail(conversation, error)
    return error
  }

  const requestWithin = (conversation: Conversation, method: string, params: Json) => {
    const { connection } = conversation
    const expired = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      if (!timedOutConnections.has(connection))
        timedOutConnections.set(connection, timeOut(conversation, connection, method))
      void timedOutConnections.get(connection)?.then(expired.reject)
    }, requestTimeoutMilliseconds)
    const answered = connection.request(method, params).catch(async (error) => {
      throw (await timedOutConnections.get(connection)) ?? error
    })
    return Promise.race([answered, expired.promise]).finally(() => clearTimeout(timer))
  }

  const answer = (conversation: Conversation, pending: PendingQuestion, body: Answer) => {
    const result = pending.resultOf(body)
    if (!result) return false
    conversation.questions.delete(String(pending.update.questionId))
    pending.resolve(result)
    emit(conversation, {
      sessionUpdate: 'question_answered',
      ...pending.update,
      answers: body.answers ?? {},
      ...(body.free && { free: body.free }),
      ...(typeof body.answeredBy === 'string' && { answeredBy: body.answeredBy }),
    })
    return true
  }

  const closeQuestions = (conversation: Conversation, reason: string, requestId?: number | string) => {
    for (const [questionId, pending] of conversation.questions)
      if (requestId === undefined || pending.requestId === requestId) {
        conversation.questions.delete(questionId)
        pending.resolve(pending.cancelled)
        emit(conversation, { sessionUpdate: 'question_closed', ...pending.update, reason })
      }
  }

  const ask = (
    conversation: Conversation,
    requestId: number | string,
    question: Json,
    { resultOf, cancelled, subAnswer }: Pick<PendingQuestion, 'resultOf' | 'cancelled'> & { subAnswer: Answer },
  ) => {
    const pending = {
      ...Promise.withResolvers<Json>(),
      requestId,
      update: definedFieldsOf({ questionId: crypto.randomUUID(), ...question }),
      resultOf,
      cancelled,
    }
    conversation.questions.set(String(pending.update.questionId), pending)
    if (conversation.isSub) answer(conversation, pending, subAnswer)
    else emit(conversation, { sessionUpdate: 'question', ...pending.update }, false)
    return pending.promise
  }

  const onRequest = (conversation: Conversation, { id, method, params }: AdapterRequest) => {
    if (method !== 'elicitation/create') return undefined
    if (params.mode !== 'form') return Promise.resolve({ action: 'decline' })
    const { shape, questions } = formOf(params)
    return ask(
      conversation,
      id,
      { toolCallId: params.toolCallId, kind: 'question', questions },
      {
        resultOf: (body) => (body.approve === undefined ? formResultOf(shape, questions, body) : undefined),
        cancelled: { action: 'cancel' },
        subAnswer: { free: Object.fromEntries(questions.map((question) => [String(question.id), subAnswerText])) },
      },
    )
  }

  const takeJoinedPrompt = (conversation: Conversation, promptId: string) => {
    const { running } = conversation
    if (!running?.steeredPromptIds.delete(promptId)) return
    rememberPrompt(conversation, promptId)
    running.joinedPromptIds.push(promptId)
    emit(conversation, { sessionUpdate: 'prompt_joined', promptId })
  }

  const onUpdate = (conversation: Conversation, update: Json) => {
    if (conversation.isReloading) return
    if (update.sessionUpdate === 'steer_taken') return takeJoinedPrompt(conversation, String(update.steerId))
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions))
      conversation.configOptions = update.configOptions
    const toolCallId = String(update.toolCallId)
    if (update.sessionUpdate === 'tool_call') {
      const isAnnounced = !isAwaitingInput(update)
      conversation.toolCalls.set(toolCallId, { call: update, isAnnounced, output: '' })
      return isAnnounced ? emit(conversation, update) : undefined
    }
    if (update.sessionUpdate !== 'tool_call_update') return emit(conversation, update)
    const previous = conversation.toolCalls.get(toolCallId)
    const merged = { ...previous?.call, ...definedFieldsOf(update), sessionUpdate: 'tool_call_update' }
    const output = outputTailOf((previous?.output ?? '') + outputChunkOf(update), keptCommandOutputCharacters)
    const isFinished = terminalToolStatuses.includes(String(update.status))
    const wasAnnounced = previous?.isAnnounced ?? true
    const isAnnounced = wasAnnounced || isFinished || update.status === 'in_progress' || !hasNoInput(merged)
    if (!wasAnnounced && isAnnounced) emit(conversation, { ...merged, sessionUpdate: 'tool_call' })
    if (!isFinished) {
      conversation.toolCalls.set(toolCallId, { call: merged, isAnnounced, output })
      if (!isAnnounced) return
      const liveOutput = outputTailOf(output, liveOutputCharacters)
      return emit(conversation, output === '' ? update : { ...update, rawOutput: { formatted_output: liveOutput } })
    }
    conversation.toolCalls.delete(toolCallId)
    emit(conversation, withTerminalOutput(merged, output, terminalMetaOf(update).terminal_exit?.exit_code), true)
  }

  const announceHeldToolCalls = (conversation: Conversation) => {
    for (const [toolCallId, held] of conversation.toolCalls) {
      if (held.isAnnounced) continue
      conversation.toolCalls.set(toolCallId, { ...held, isAnnounced: true })
      emit(conversation, { ...held.call, sessionUpdate: 'tool_call' })
    }
  }

  const setConfigOption = async (conversation: Conversation, key: string, value: string) => {
    const option = conversation.configOptions.find((candidate) => candidate.category === key || candidate.id === key)
    if (!option || !conversation.sessionId) return false
    const result = await requestWithin(conversation, 'session/set_config_option', {
      sessionId: conversation.sessionId,
      configId: option.id,
      value,
    })
    if (Array.isArray(result.configOptions)) conversation.configOptions = result.configOptions
    return true
  }

  const switchModel = async (conversation: Conversation, model?: string, thoughtLevel?: string) => {
    if (model && !(await setConfigOption(conversation, 'model', model)))
      throw new AcpError('The adapter lists no models')
    const thoughtLevels = (conversation.configOptions.find((option) => option.category === 'thought_level')?.options ??
      []) as { value?: string }[]
    if (thoughtLevel && thoughtLevels.some((level) => level.value === thoughtLevel))
      await setConfigOption(conversation, 'thought_level', thoughtLevel)
    emit(conversation, { sessionUpdate: 'config_option_update', configOptions: conversation.configOptions })
  }

  const reopened = async (conversation: Conversation, sessionId: string, sessionParams: Json, isReload: boolean) => {
    const request = (method: string) =>
      requestWithin(conversation, method, { sessionId, ...sessionParams }).then(
        (result): Json => ({ ...result, sessionId }),
        () => undefined,
      )
    if (!isReload) return request('session/resume')
    conversation.isReloading = true
    const loaded = await request('session/load').finally(() => {
      conversation.isReloading = false
    })
    return loaded ?? request('session/resume')
  }

  const removeAbandonedRefreshLockOf = (conversation: Conversation) => {
    const attributes = { 'conversation.id': conversation.id }
    try {
      if (removeAbandonedRefreshLock(homeDirectory))
        log.warn({ event: 'agent.refresh_lock_removed', body: 'Removed an abandoned login refresh lock', attributes })
    } catch (error) {
      log.warn({
        event: 'agent.refresh_lock_removal_failed',
        body: 'Could not remove an abandoned login refresh lock',
        attributes,
        error,
      })
    }
  }

  const start = async (conversation: Conversation, { agent }: Launch, isReload = false) => {
    if (agent?.adapter !== 'pi-rpc') removeAbandonedRefreshLockOf(conversation)
    const request = (method: string, params: Json) => requestWithin(conversation, method, params)
    const sessionParams = {
      cwd: conversation.cwd,
      mcpServers: mcpServersOf(agent?.mcp_config),
      _meta: { systemPrompt: { excludeDynamicSections: true } },
    }
    const initialized = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
    })
    conversation.promptCapabilities = promptCapabilitiesOf(initialized)
    conversation.canSteer = (initialized._meta as SteeringMeta | undefined)?.steering?.supported === true
    const resumeSessionId = agent?.acp_resume_session_id
    const resumed = resumeSessionId && (await reopened(conversation, resumeSessionId, sessionParams, isReload))
    const session = resumed || (await request('session/new', sessionParams))
    const sessionId = String(session.sessionId)
    const modes = session.modes as { currentModeId?: string; availableModes?: { id: string }[] } | undefined
    const permissiveMode = permissiveModes.find((modeId) => modes?.availableModes?.some((mode) => mode.id === modeId))
    if (permissiveMode) await request('session/set_mode', { sessionId, modeId: permissiveMode })
    conversation.sessionId = sessionId
    conversation.configOptions = Array.isArray(session.configOptions) ? session.configOptions : []
    emit(conversation, {
      sessionUpdate: 'session_started',
      sessionId,
      resumeFailed: Boolean(resumeSessionId) && !resumed,
      models: session.models,
      modes: session.modes,
      configOptions: conversation.configOptions,
    })
    if (agent?.acp_model || agent?.acp_thought_level)
      await switchModel(conversation, agent.acp_model, agent.acp_thought_level)
    await reportWorkspace(conversation)
    if (conversation.status === 'starting') conversation.status = 'idle'
  }

  const emitToCheckout = (cwd: string, update: Json, completed?: boolean) => {
    for (const conversation of conversations.values())
      if (conversation.cwd === cwd && !conversation.isSub) emit(conversation, update, completed)
  }

  const runSetup = async (cwd: string, command: string) => {
    try {
      emptySetupFiles(homeDirectory)
    } catch (error) {
      log.warn({ event: 'agent.setup', body: 'The setup files could not be emptied', error })
    }
    return runCommand(
      command,
      cwd,
      { ...toolEnvironmentWith({}), ...setupFilesOf(homeDirectory) },
      setupTimeoutMilliseconds,
      (soFar) =>
        emitToCheckout(cwd, {
          sessionUpdate: 'tool_call_update',
          toolCallId: setupToolCallId,
          status: 'in_progress',
          rawOutput: { formatted_output: outputTailOf(soFar, liveOutputCharacters) },
        }),
    )
  }

  const setUp = async (cwd: string, command: string) => {
    const startedAt = performance.now()
    runningSetups.set(cwd, command)
    emitToCheckout(cwd, setupStartOf(command))
    const { exitCode, output } = await runSetup(cwd, command).finally(() => runningSetups.delete(cwd))
    log.info({
      event: 'agent.setup',
      body: 'Setup script ended',
      attributes: {
        'process.exit.code': exitCode,
        'setup.timed_out': exitCode === undefined,
        duration_ms: Math.round(performance.now() - startedAt),
      },
    })
    emitToCheckout(
      cwd,
      {
        sessionUpdate: 'tool_call_update',
        ...setupCallOf(command),
        status: exitCode === 0 ? 'completed' : 'failed',
        rawOutput: { formatted_output: output, ...(exitCode !== undefined && { exit_code: exitCode }) },
      },
      true,
    )
    if (exitCode === undefined)
      emitToCheckout(cwd, {
        sessionUpdate: 'setup_failed',
        command,
        timeoutMinutes: setupTimeoutMilliseconds / 60_000,
        output: lastLinesOf(output),
      })
    else if (exitCode !== 0)
      emitToCheckout(cwd, { sessionUpdate: 'setup_failed', command, exitCode, output: lastLinesOf(output) })
    return exitCode
  }

  const setUpOnce = (conversation: Conversation, command: string) => {
    const { cwd } = conversation
    const running = runningSetups.get(cwd)
    if (running) emit(conversation, setupStartOf(running))
    const setup = setups.get(cwd) ?? loggedSetup(setUp(cwd, command))
    setups.set(cwd, setup)
    return setup
  }

  const loggedSetup = (setup: Promise<unknown>) =>
    setup.then(
      () => undefined,
      (error) => log.warn({ event: 'agent.setup', body: 'The setup script could not run', error }),
    )

  const prepared = async ({ repository }: { repository: Preparation }) => {
    const cwd = workspaceDirectory
    const checkout = await prepare(cwd, repository, inheritedEnvironmentOf(), checkoutDirectories)
    const setupCommand = repository.setup_command?.trim()
    if (checkout.failure || !setupCommand) return { ...checkout, setupCommand, isSetUp: !checkout.failure }
    const setup = setUp(cwd, setupCommand)
    setups.set(cwd, loggedSetup(setup))
    const isSetUp = (await setup.catch(() => undefined)) === 0
    if (!isSetUp) setups.delete(cwd)
    return { ...checkout, setupCommand, isSetUp }
  }

  const startPreparing = (body: { repository?: Partial<Preparation> }) => {
    const { url, token, setup_command } = body.repository ?? {}
    if (typeof url !== 'string' || typeof token !== 'string')
      return Response.json({ error: 'repository.url and repository.token must be strings' }, { status: 400 })
    if (!preparation) {
      const done = prepared({ repository: { url, token, ...(typeof setup_command === 'string' && { setup_command }) } })
      const started: Preparing = { done, isClaimed: false }
      preparation = started
      done.then(
        ({ failure, branch, isRestored, isSetUp }) => {
          started.outcome = failure ? { state: 'failed', failure } : { state: 'ready', branch, isRestored, isSetUp }
        },
        (error) => {
          started.outcome = { state: 'failed', failure: errorUpdateOf(error).message }
        },
      )
    }
    return Response.json(preparation.outcome ?? { state: 'preparing' }, { status: 202 })
  }

  const forgetPreparedSetupIfMoved = async (cwd: string, setupCommand: string | undefined) => {
    if (!preparation || preparation.isClaimed || cwd !== workspaceDirectory) return
    preparation.isClaimed = true
    const { head, setupCommand: preparedCommand } = await preparation.done
    const isUnchanged = preparedCommand === setupCommand && head === (await headOf(cwd, inheritedEnvironmentOf()))
    if (!isUnchanged) setups.delete(cwd)
  }

  const isStoppedBeforeItsTurn = (conversation: Conversation, waiterId: string, previousTurn: Promise<void>) =>
    new Promise<boolean>((resolve) => {
      conversation.startWaiters.set(waiterId, () => resolve(true))
      previousTurn
        .then(() => conversation.started)
        .then(
          () => resolve(false),
          () => resolve(false),
        )
    }).finally(() => {
      conversation.startWaiters.delete(waiterId)
    })

  const stopWaitingToStart = ({ startWaiters }: Conversation, promptId: string | undefined) => {
    const stops = promptId === undefined ? [...startWaiters.values()] : [startWaiters.get(promptId)]
    const waiting = stops.filter((stop) => stop !== undefined)
    for (const stop of waiting) stop()
    return waiting.length > 0
  }

  const readWorkspace = async (read: string, parameters: URLSearchParams) => {
    const environment = lockFreeReadEnvironmentOf()
    const path = parameters.get('path') ?? ''
    if (read === 'checks') return Response.json(checksRunner.status())
    if (read === 'chunk') {
      const chunk = await downloads.chunk(parameters)
      return chunk ? Response.json(chunk) : Response.json({ error: 'Not found' }, { status: 404 })
    }
    if (read === 'tree') return Response.json(await treeOf(workspaceDirectory, path, environment))
    if (read === 'changes' || read === 'commits' || read === 'status')
      return Response.json(await branchReads[read](workspaceDirectory, parameters.get('base') ?? '', environment))
    if (read === 'media') {
      const media = await mediaOf(workspaceDirectory, path)
      if (media && 'isTooLarge' in media) return Response.json({ error: 'Too large' }, { status: 413 })
      return media ? Response.json(media) : Response.json({ error: 'Not found' }, { status: 404 })
    }
    const file = await fileOf(workspaceDirectory, path)
    return file ? Response.json(file) : Response.json({ error: 'Not found' }, { status: 404 })
  }

  const checkedOut = (id: string, cwd: string, repository: Repository) => {
    const checkout =
      checkouts.get(id) ??
      (async () => {
        await preparation?.done
        const checkout = await checkOut(cwd, repository, inheritedEnvironmentOf(), checkoutDirectories)
        if (!checkout.failure) await forgetPreparedSetupIfMoved(cwd, checkout.setupCommand)
        return checkout
      })()
    checkouts.set(id, checkout)
    return checkout.finally(() => checkouts.delete(id))
  }

  const reportAdapterFailure = (
    conversation: Conversation,
    errorOutput: string[],
    error: unknown,
    attributes: Record<string, string> = {},
  ) =>
    log.warn({
      event: 'agent.adapter_failed',
      body: 'The agent adapter failed',
      attributes: { 'conversation.id': conversation.id, 'adapter.error_output': errorOutput.join('\n'), ...attributes },
      error,
    })

  const connectionOf = (conversation: () => Conversation, launch: Launch, command: string[], cwd: string) => {
    const isCurrent = () => conversation().connection === connection
    const connection: AdapterConnection = (launch.agent?.adapter === 'pi-rpc' ? connectPi : connectAdapter)(
      { command, env: toolEnvironmentWith(launch.secrets), cwd },
      {
        onUpdate: (params) => {
          if (isCurrent()) onUpdate(conversation(), (params.update ?? {}) as Json)
        },
        onRequest: (request) => onRequest(conversation(), request),
        onCancelRequest: (requestId) => closeQuestions(conversation(), 'cancelled', requestId),
        onExit: (code) => {
          const exited = conversation()
          if (conversations.get(exited.id) !== exited || !isCurrent() || timedOutConnections.has(connection)) return
          const errorOutput = errorOutputOf(exited, connection)
          const error = new AcpError(withSummary(`The adapter exited with code ${code}`, errorOutput))
          reportAdapterFailure(exited, errorOutput, error)
          fail(exited, error)
        },
      },
    )
    return connection
  }

  const relaunchOf = ({ launch, sessionId, configOptions }: Conversation): Launch => ({
    ...launch,
    agent: {
      ...launch.agent,
      acp_resume_session_id: sessionId ?? launch.agent?.acp_resume_session_id,
      acp_model: currentValueOf(configOptions, 'model') ?? launch.agent?.acp_model,
      acp_thought_level: currentValueOf(configOptions, 'thought_level') ?? launch.agent?.acp_thought_level,
    },
  })

  const restart = async (conversation: Conversation) => {
    const previous = conversation.connection
    const launch = relaunchOf(conversation)
    conversation.connection = connectionOf(
      () => conversation,
      launch,
      launch.agent?.acp_command as string[],
      conversation.cwd,
    )
    previous.close()
    closeQuestions(conversation, 'stopped')
    announceHeldToolCalls(conversation)
    conversation.toolCalls.clear()
    conversation.status = 'starting'
    conversation.failure = undefined
    await Promise.race([previous.closed, Bun.sleep(adapterCloseWaitMilliseconds)])
    conversation.started = start(conversation, launch, true).catch((error) => {
      fail(conversation, error)
      conversation.connection.close()
    })
    await conversation.started
  }

  const launched = async (conversation: Conversation) => {
    conversation.isSettingUp = false
    if (conversations.get(conversation.id) !== conversation) return
    const { launch } = conversation
    try {
      conversation.connection = connectionOf(
        () => conversation,
        launch,
        launch.agent?.acp_command as string[],
        conversation.cwd,
      )
      await start(conversation, launch)
    } catch (error) {
      fail(conversation, error)
      conversation.connection.close()
    }
  }

  const startedUnlessSettingUp = async (conversation: Conversation) => {
    if (!conversation.isSettingUp) await conversation.started
    return Response.json({ id: conversation.id, ...summaryOf(conversation) })
  }

  const create = async (launch: Launch) => {
    const command = launch.agent?.acp_command
    if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === 'string'))
      return Response.json({ error: 'agent.acp_command must be a list of strings' }, { status: 400 })
    if (launch.id !== undefined && !conversationIdPattern.test(String(launch.id)))
      return Response.json({ error: 'id must be letters, digits, - or _' }, { status: 400 })
    const known = launch.id === undefined ? undefined : conversations.get(launch.id)
    if (known) return startedUnlessSettingUp(known)
    const id = launch.id ?? crypto.randomUUID()
    const cwd = launch.workspace?.working_dir ?? workspaceDirectory
    const { failure, setupCommand } =
      launch.repository && !launch.parent_conversation_id ? await checkedOut(id, cwd, launch.repository) : {}
    const raced = conversations.get(id)
    if (raced) return startedUnlessSettingUp(raced)
    if (failure) return Response.json({ id, execution_status: 'error', error: failure }, { status: 201 })
    const conversation: Conversation = {
      id,
      launch,
      isReloading: false,
      status: 'starting',
      isSub: Boolean(launch.parent_conversation_id),
      cwd,
      questions: new Map(),
      configOptions: [],
      promptCapabilities: noPromptCapabilities,
      canSteer: false,
      events: [],
      bufferedBytes: 0,
      lastSeq: 0,
      toolCalls: new Map(),
      turnEnds: new Map(),
      promptsInFlight: 0,
      sockets: new Set(),
      started: Promise.resolve(),
      isSettingUp: false,
      startWaiters: new Map(),
      lastTurn: Promise.resolve(),
      connection: unspawnedConnection,
    }
    conversations.set(id, conversation)
    const setup = setupCommand ? setUpOnce(conversation, setupCommand) : Promise.resolve()
    conversation.isSettingUp = Boolean(setupCommand) && runningSetups.has(cwd)
    conversation.started = setup.then(() => launched(conversation))
    if (!conversation.isSettingUp) await conversation.started
    return Response.json({ id, ...summaryOf(conversation) }, { status: 201 })
  }

  const summaryOf = (conversation: Conversation) => ({
    execution_status: conversation.status,
    acp_session_id: conversation.sessionId,
    error: conversation.failure,
  })

  const prompt = (
    conversation: Conversation,
    body: { content?: PromptBlock[]; prompt_id?: unknown },
    traceHeaders: Record<string, unknown>,
  ) => {
    const promptId = typeof body.prompt_id === 'string' ? body.prompt_id : undefined
    if (promptId && conversation.turnEnds.has(promptId)) {
      const turnEnd = conversation.turnEnds.get(promptId)
      if (turnEnd) emit(conversation, turnEnd)
      return Response.json({})
    }
    if (conversation.status === 'error')
      return Response.json({ error: 'The conversation has no running session' }, { status: 409 })
    if (promptId) rememberPrompt(conversation, promptId)
    const previousTurn = conversation.lastTurn
    const thisTurn = Promise.withResolvers<void>()
    conversation.lastTurn = thisTurn.promise
    conversation.status = 'running'
    conversation.promptsInFlight += 1
    const isLastInFlight = () => {
      conversation.promptsInFlight -= 1
      return conversation.promptsInFlight === 0
    }
    const startedAt = performance.now()
    const promptParams = async () => ({
      sessionId: conversation.sessionId,
      prompt: await promptBlocksOf(attachmentDirectories, body.content ?? [], conversation.promptCapabilities),
    })
    const turnEnded = (stopReason: unknown) =>
      log.info({
        event: 'agent.turn',
        body: 'Agent turn ended',
        attributes: {
          'conversation.id': conversation.id,
          'agent.stop_reason': String(stopReason),
          duration_ms: Math.round(performance.now() - startedAt),
        },
      })
    let hasReachedAdapter = false
    const running: RunningTurn = {
      promptId,
      joinedPromptIds: [],
      steeredPromptIds: new Set(),
      promptSent: Promise.withResolvers(),
    }
    const endTurn = (stopReason: unknown) => {
      const update = { sessionUpdate: 'turn_end', stopReason, ...(promptId && { promptId }) }
      for (const turnPromptId of [promptId, ...running.joinedPromptIds])
        if (turnPromptId) conversation.turnEnds.set(turnPromptId, update)
      if (hasReachedAdapter) {
        closeQuestions(conversation, 'turn_end')
        announceHeldToolCalls(conversation)
      }
      emit(conversation, update)
    }
    const ended = (result: Json) => {
      turnEnded(result.stopReason)
      if (isLastInFlight()) conversation.status = 'finished'
      endTurn(result.stopReason)
      void reportWorkspace(conversation)
    }
    const failed = (error: unknown) => {
      log.warn({
        event: 'agent.turn',
        body: 'Agent turn failed',
        attributes: {
          'conversation.id': conversation.id,
          duration_ms: Math.round(performance.now() - startedAt),
        },
        error,
      })
      const isLast = isLastInFlight()
      if (conversation.status !== 'error') {
        if (isLast) conversation.status = 'finished'
        emit(conversation, errorUpdateOf(error))
      }
      endTurn('error')
      void reportWorkspace(conversation)
    }
    const endedByRestart = () => {
      isLastInFlight()
      turnEnded('restarted')
      endTurn('cancelled')
    }
    const promptOnce = async (onDeadSession: (errorOutput: string[], hasStreamed: boolean) => Promise<void>) => {
      const { connection } = conversation
      const promptSeq = conversation.lastSeq
      try {
        const answered = connection.request('session/prompt', await promptParams())
        running.promptSent.resolve()
        ended(await answered)
      } catch (rejection) {
        const error = (await timedOutConnections.get(connection)) ?? rejection
        if (conversation.connection !== connection) return endedByRestart()
        if (!isDeadSession(error) || conversation.launch.agent?.adapter === 'pi-rpc') return failed(error)
        const hasStreamed = conversation.lastSeq !== promptSeq
        running.promptSent = Promise.withResolvers()
        await restart(conversation)
        const errorOutput = errorOutputOf(conversation, connection)
        reportAdapterFailure(conversation, errorOutput, error)
        if (conversation.status === 'error') return failed(error)
        await onDeadSession(errorOutput, hasStreamed)
      }
    }
    void withSpan(
      'agent.turn',
      { 'conversation.id': conversation.id },
      async () => {
        try {
          if (await isStoppedBeforeItsTurn(conversation, promptId ?? crypto.randomUUID(), previousTurn))
            return ended({ stopReason: 'cancelled' })
          if (!conversation.sessionId || conversation.status === 'error')
            return failed(new AcpError(conversation.failure ?? 'The agent could not start'))
          conversation.status = 'running'
          conversation.running = running
          hasReachedAdapter = true
          await promptOnce(async (errorOutput, hasStreamed) => {
            const notice = new AcpError(restartedNoticeOf(errorOutput))
            if (hasStreamed) return failed(notice)
            conversation.status = 'running'
            await promptOnce(async () => failed(notice))
          })
        } finally {
          if (conversation.running === running) conversation.running = undefined
          running.promptSent.resolve()
          thisTurn.resolve()
        }
      },
      contextOf(traceHeaders),
    )
    return Response.json({})
  }

  const promptSentOf = async (running: RunningTurn) => {
    for (let sent = running.promptSent; ; sent = running.promptSent) {
      await sent.promise
      if (running.promptSent === sent) return
    }
  }

  const steerOverAcp = async (conversation: Conversation, running: RunningTurn, promptId: string, prompt: Json[]) => {
    await promptSentOf(running)
    if (conversation.running !== running) throw new AcpError('The turn ended before the agent took the message')
    const { sessionId } = conversation
    const { outcome } = await conversation.connection.request('_session/steering', {
      sessionId,
      prompt,
      _meta: { steering: { idleBehavior: 'promptRequired' } },
    })
    if (outcome === 'injected') return takeJoinedPrompt(conversation, promptId)
    if (outcome === 'startedNewTurn') conversation.connection.notify('session/cancel', { sessionId })
    throw new AcpError(`The agent did not take the message: ${String(outcome)}`)
  }

  const handedOverAcp = (conversation: Conversation, running: RunningTurn, promptId: string, prompt: Json[]) => {
    const handOff = steerOverAcp(conversation, running, promptId, prompt)
    conversation.lastTurn = Promise.all([conversation.lastTurn, handOff.catch(() => {})]).then(() => {})
    return handOff
  }

  const join = async (conversation: Conversation, body: { content?: PromptBlock[]; prompt_id?: unknown }) => {
    const promptId = typeof body.prompt_id === 'string' ? body.prompt_id : undefined
    if (!promptId) return Response.json({ error: 'prompt_id must be a string' }, { status: 400 })
    const { running, sessionId } = conversation
    if (conversation.turnEnds.has(promptId) || running?.steeredPromptIds.has(promptId)) return Response.json({})
    const isPi = conversation.launch.agent?.adapter === 'pi-rpc'
    if (!isPi && !conversation.canSteer)
      return Response.json({ error: 'This agent takes messages only between turns' }, { status: 409 })
    if (!running || !sessionId) return Response.json({ error: 'The agent has no turn running' }, { status: 409 })
    running.steeredPromptIds.add(promptId)
    try {
      const prompt = await promptBlocksOf(attachmentDirectories, body.content ?? [], conversation.promptCapabilities)
      if (isPi) await conversation.connection.request('session/steer', { sessionId, prompt, steerId: promptId })
      else await handedOverAcp(conversation, running, promptId, prompt)
    } catch (error) {
      running.steeredPromptIds.delete(promptId)
      return Response.json({ error: errorUpdateOf(error).message }, { status: 409 })
    }
    return conversation.running === running || conversation.turnEnds.has(promptId)
      ? Response.json({})
      : Response.json({ error: 'The turn ended before the agent took the message' }, { status: 409 })
  }

  const remove = (conversation: Conversation) => {
    conversations.delete(conversation.id)
    conversation.connection.close()
    for (const socket of conversation.sockets) socket.close()
    return Response.json({})
  }

  const cancelNeverReceived = (conversation: Conversation, promptId: string) => {
    rememberPrompt(conversation, promptId)
    const turnEnd = { sessionUpdate: 'turn_end', stopReason: 'cancelled', promptId }
    conversation.turnEnds.set(promptId, turnEnd)
    emit(conversation, turnEnd)
    return Response.json({})
  }

  const interrupt = async (conversation: Conversation, { prompt_id }: { prompt_id?: unknown }) => {
    const promptId = typeof prompt_id === 'string' ? prompt_id : undefined
    if (promptId && !conversation.turnEnds.has(promptId)) return cancelNeverReceived(conversation, promptId)
    if (promptId && conversation.turnEnds.get(promptId) !== undefined) return Response.json({})
    const stopsWaiting = promptId !== undefined || !conversation.running
    if ((stopsWaiting && stopWaitingToStart(conversation, promptId)) || conversation.isSettingUp)
      return Response.json({})
    await conversation.started
    if (promptId && conversation.running?.promptId !== promptId) {
      stopWaitingToStart(conversation, promptId)
      return Response.json({})
    }
    const wasRunning = conversation.running !== undefined
    if (conversation.sessionId) conversation.connection.notify('session/cancel', { sessionId: conversation.sessionId })
    if (!wasRunning) stopWaitingToStart(conversation, promptId)
    closeQuestions(conversation, 'stopped')
    return Response.json({})
  }

  const actedWhileSettingUp = (conversation: Conversation, action: string | undefined, choice?: ModelChoice) => {
    if (action === 'restart') return Response.json({ id: conversation.id, ...summaryOf(conversation) })
    if (action !== 'switch_acp_model' || !choice) return Response.json({ error: 'Not found' }, { status: 404 })
    const { model, thoughtLevel } = choice
    const { agent } = conversation.launch
    conversation.launch = {
      ...conversation.launch,
      agent: {
        ...agent,
        acp_model: model ?? agent?.acp_model,
        acp_thought_level: thoughtLevel ?? agent?.acp_thought_level,
      },
    }
    return Response.json({})
  }

  const route = async (method: string, { pathname, searchParams }: URL, request: Request) => {
    if (method === 'POST' && pathname === '/api/conversations') return create(await request.json())
    if (pathname === '/api/prepare' && method === 'POST') return startPreparing(await request.json())
    if (pathname === '/api/prepare' && method === 'GET')
      return preparation
        ? Response.json(preparation.outcome ?? { state: 'preparing' })
        : Response.json({ error: 'Not found' }, { status: 404 })
    const [, read] = workspaceRoute.exec(pathname) ?? []
    if (read && method === 'GET') return readWorkspace(read, searchParams)
    const [, workspaceAction] = workspaceActionRoute.exec(pathname) ?? []
    if (method === 'POST' && workspaceAction) {
      const acted = await actions[workspaceAction as keyof typeof actions](
        workspaceDirectory,
        await request.json(),
        workspaceAction === 'merge' ? toolEnvironmentWith({}) : inheritedEnvironmentOf(),
      )
      return 'failure' in acted ? Response.json({ error: acted.failure }, { status: 422 }) : Response.json(acted)
    }
    const [, conversationId = '', action, questionId] = conversationRoute.exec(pathname) ?? []
    const conversation = conversations.get(conversationId)
    if (!conversation) return Response.json({ error: 'Not found' }, { status: 404 })
    if (questionId && method === 'POST') {
      const pending = conversation.questions.get(questionId)
      if (!pending) return Response.json({ error: 'The question is closed' }, { status: 409 })
      return answer(conversation, pending, await request.json())
        ? Response.json({})
        : Response.json({ error: 'The answer does not fit the question' }, { status: 400 })
    }
    if (questionId) return Response.json({ error: 'Not found' }, { status: 404 })
    if (method === 'GET' && !action) return Response.json({ id: conversation.id, ...summaryOf(conversation) })
    if (method === 'DELETE' && !action) return remove(conversation)
    if (method !== 'POST') return Response.json({ error: 'Not found' }, { status: 404 })
    if (action === 'attachments' || action === 'attachment_pieces')
      return saveAttachment(savingPlaces, await request.json())
    if (action === 'events')
      return prompt(conversation, await request.json(), {
        traceparent: request.headers.get('traceparent'),
        tracestate: request.headers.get('tracestate'),
      })
    if (action === 'joins') return join(conversation, await request.json())
    if (action === 'interrupt') return interrupt(conversation, await request.json().catch(() => ({})))
    const choice = action === 'switch_acp_model' ? ((await request.json()) as ModelChoice) : undefined
    if (conversation.isSettingUp) return actedWhileSettingUp(conversation, action, choice)
    await conversation.started
    if (action === 'restart') {
      await restart(conversation)
      return Response.json({ id: conversation.id, ...summaryOf(conversation) })
    }
    if (choice) {
      await switchModel(conversation, choice.model, choice.thoughtLevel)
      return Response.json({})
    }
    return Response.json({ error: 'Not found' }, { status: 404 })
  }

  const server = Bun.serve({
    port,
    fetch: async (request, server) => {
      const { pathname, searchParams } = new URL(request.url)
      if (request.method === 'GET' && pathname === '/ready')
        return Response.json({ status: 'ready', agentVersion, protocolVersion: agentProtocolVersion })
      const [, socketConversationId] = socketRoute.exec(pathname) ?? []
      if (socketConversationId) {
        if (!conversations.has(socketConversationId)) return Response.json({ error: 'Not found' }, { status: 404 })
        const after = Number(searchParams.get('after') ?? 0)
        const data = {
          conversationId: socketConversationId,
          after: Number.isSafeInteger(after) ? after : 0,
          isAuthenticated: false,
        }
        return server.upgrade(request, { data })
          ? undefined
          : Response.json({ error: 'Upgrade failed' }, { status: 400 })
      }
      if (!isApiKey(request.headers.get('x-session-api-key')))
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      return route(request.method, new URL(request.url), request).catch((error) =>
        Response.json({ error: errorUpdateOf(error).message }, { status: 502 }),
      )
    },
    websocket: {
      data: {} as SocketData,
      closeOnBackpressureLimit: true,
      open: (socket) =>
        void setTimeout(() => {
          if (!socket.data.isAuthenticated) socket.close(1008, 'Unauthorized')
        }, authTimeoutMilliseconds),
      message: (socket, message) => {
        if (socket.data.isAuthenticated) return
        const conversation = conversations.get(socket.data.conversationId)
        const auth = (() => {
          try {
            return JSON.parse(String(message))
          } catch {
            return undefined
          }
        })()
        if (!conversation || auth?.type !== 'auth' || !isApiKey(auth.session_api_key))
          return void socket.close(1008, 'Unauthorized')
        socket.data.isAuthenticated = true
        const { workspace } = conversation
        if (workspace && workspace.seq <= socket.data.after) socket.send(JSON.stringify(workspace))
        const firstBufferedSeq = conversation.events[0]?.seq ?? conversation.lastSeq + 1
        if (firstBufferedSeq > socket.data.after + 1)
          socket.send(lostEventsFrameOf(conversation.id, socket.data.after, firstBufferedSeq))
        for (const event of conversation.events) if (event.seq > socket.data.after) socket.send(event.frame)
        conversation.sockets.add(socket)
      },
      close: (socket) => {
        conversations.get(socket.data.conversationId)?.sockets.delete(socket)
      },
    },
  })

  return {
    port: Number(server.port),
    stop: () => {
      for (const conversation of conversations.values()) remove(conversation)
      void downloads.stop()
      void server.stop(true)
    },
  }
}
