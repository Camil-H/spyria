import { Hono } from 'hono'

type FakeLlmStep = (
  | { think: string }
  | { command: string }
  | { read: string }
  | { edit: { path: string; create?: string; oldText?: string; newText?: string } }
  | { fail: string }
  | { tool: string; arguments?: Record<string, unknown> }
  | { task: string }
) & { say?: string; hold?: string }
type FakeRouteAnswer = { tier: string; confidence: string | number; effort: string; prose?: boolean }
type FakeRoute = FakeRouteAnswer | 'fail' | 'slow'
export type FakeLlmScript = {
  text?: string
  wordDelayMilliseconds?: number
  command?: string
  steps?: FakeLlmStep[]
  route?: FakeRoute
  delegateRoute?: FakeRoute
  subagents?: Record<string, FakeLlmScript>
  summary?: string
  hold?: string
  cache?: { read: number; write: number }
  held?: (name: string) => Promise<unknown>
  whenPrompted?: { includes: string; script: FakeLlmScript }[]
}
type CompletionRequest = {
  model?: string
  temperature?: number
  stream?: boolean
  response_format?: object
  messages?: { role: string; content?: unknown }[]
  reasoning_effort?: string
  tools?: { function: { name: string } }[]
}

const defaultText = 'Understood, working on it.'
const unsureRoute: FakeRouteAnswer = { tier: 'medium', confidence: 'low', effort: 'medium' }
const decisionConfidenceOf = (confidence: string | number) =>
  typeof confidence === 'number' ? confidence : confidence === 'high' ? 0.95 : 0.5
const slowRouteMilliseconds = 1_000
const streamedWordDelayMilliseconds = 30
const workingDirectory = '/workspace/project/'
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
const completionOf = (choice: object, extra: object = {}) => ({
  id: 'fake',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'fake',
  choices: [{ index: 0, ...choice }],
  ...extra,
})
const eventOf = (data: object) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)
const wordsOf = (text: string) => text.split(/(?<= )/).filter(Boolean)

const piToolCallOf = (step: FakeLlmStep) =>
  'command' in step
    ? { name: 'bash', arguments: { command: step.command } }
    : 'read' in step
      ? { name: 'read', arguments: { path: `${workingDirectory}${step.read}` } }
      : 'edit' in step
        ? step.edit.create === undefined
          ? {
              name: 'edit',
              arguments: {
                path: `${workingDirectory}${step.edit.path}`,
                edits: [{ oldText: step.edit.oldText, newText: step.edit.newText }],
              },
            }
          : { name: 'write', arguments: { path: `${workingDirectory}${step.edit.path}`, content: step.edit.create } }
        : undefined

const toolCallOf = (step: FakeLlmStep | undefined, offeredTools: readonly string[] = [], taskId = '') => {
  const call =
    !step || 'fail' in step || 'task' in step
      ? undefined
      : 'think' in step
        ? { name: 'think', arguments: { thought: step.think } }
        : 'tool' in step
          ? {
              name: offeredTools.find((name) => name.endsWith(`_${step.tool}`)) ?? step.tool,
              arguments: step.arguments ?? {},
            }
          : piToolCallOf(step)
  return (
    call && {
      index: 0,
      id: `call_${crypto.randomUUID()}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments).replace('$taskId', taskId) },
    }
  )
}

type AnthropicBlock = { type: string; text?: string }
type AnthropicRequest = {
  stream?: boolean
  temperature?: number
  thinking?: { type?: string }
  system?: unknown
  messages?: { role: string; content: string | AnthropicBlock[] }[]
  tools?: { name: string; type?: string }[]
}
type AnthropicTurn = { thinking: string[]; step?: FakeLlmStep }
const anthropicUsageOf = (cache: FakeLlmScript['cache']) => ({
  input_tokens: 1,
  output_tokens: 1,
  ...(cache && { cache_read_input_tokens: cache.read, cache_creation_input_tokens: cache.write }),
})
const typedEventOf = (data: { type: string; [field: string]: unknown }) =>
  new TextEncoder().encode(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`)
const promptTextOf = (content: string | AnthropicBlock[]) =>
  (typeof content === 'string'
    ? content
    : content.map((block) => (block.type === 'text' || block.type === 'input_text' ? block.text : '')).join('')
  )
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim()
const anthropicTurnsOf = (steps: readonly FakeLlmStep[]) => {
  const turns: AnthropicTurn[] = [{ thinking: [] }]
  for (const step of steps) {
    const turn = turns.at(-1) as AnthropicTurn
    if ('think' in step) turn.thinking.push(step.think)
    else {
      turn.step = step
      turns.push({ thinking: [] })
    }
  }
  return turns
}
const toolUseOf = (step: FakeLlmStep | undefined, offeredTools: readonly string[], prompt: string) => {
  const piCall = step && piToolCallOf(step)
  const call = piCall
    ? { name: piCall.name, input: piCall.arguments }
    : step && 'tool' in step
      ? {
          name: offeredTools.find((name) => name.endsWith(`_${step.tool}`)) ?? step.tool,
          input: step.arguments ?? {},
        }
      : step && 'task' in step
        ? {
            name: offeredTools.find((name) => name === 'Agent' || name === 'Task') ?? 'Agent',
            input: { description: step.task, prompt: `${step.task}\n\n${prompt}`, subagent_type: 'general-purpose' },
          }
        : undefined
  return call && { type: 'tool_use', id: `toolu_${crypto.randomUUID().replaceAll('-', '')}`, ...call }
}
export const fakeSearchResult = { url: 'https://zero.rocicorp.dev/docs/introduction', title: 'Introducing Zero' }
const webSearchReplyOf = (query: string) =>
  Response.json({
    id: `msg_${crypto.randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content: [
      { type: 'server_tool_use', id: 'srvtoolu_fake', name: 'web_search', input: { query } },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'srvtoolu_fake',
        content: [{ type: 'web_search_result', ...fakeSearchResult, encrypted_content: 'fake', page_age: null }],
      },
      {
        type: 'text',
        text: `Zero syncs Postgres to the browser (searched: ${query}).`,
        citations: [
          {
            type: 'web_search_result_location',
            ...fakeSearchResult,
            encrypted_index: 'fake',
            cited_text: 'Zero syncs',
          },
        ],
      },
    ],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 40, output_tokens: 12, server_tool_use: { web_search_requests: 1 } },
  })

const anthropicReplyOf = async (request: AnthropicRequest, script: FakeLlmScript, wordDelayMilliseconds: number) => {
  const messages = request.messages ?? []
  const promptIndex = messages.findLastIndex((message) => message.role === 'user' && promptTextOf(message.content))
  const answeredSteps = messages.slice(promptIndex).filter((message) => message.role === 'assistant').length
  const steps = script.steps ?? (script.command ? [{ command: script.command }] : [])
  const turn = (request.tools?.length && anthropicTurnsOf(steps)[answeredSteps]) || { thinking: [] }
  if (turn.step && 'fail' in turn.step)
    return Response.json(
      { type: 'error', error: { type: 'overloaded_error', message: turn.step.fail } },
      { status: 529 },
    )
  const toolUse = toolUseOf(
    turn.step,
    (request.tools ?? []).map((tool) => tool.name),
    promptTextOf(messages[promptIndex]?.content ?? ''),
  )
  const thinking = turn.thinking.join(' ')
  const text = script.text ?? defaultText
  const blocks = [
    ...(thinking
      ? [
          {
            start: { type: 'thinking', thinking: '', signature: '' },
            whole: { type: 'thinking', thinking, signature: 'fake' },
            deltas: [
              { type: 'thinking_delta', thinking },
              { type: 'signature_delta', signature: 'fake' },
            ],
          },
        ]
      : []),
    toolUse
      ? {
          start: { ...toolUse, input: {} },
          whole: toolUse,
          deltas: [{ type: 'input_json_delta', partial_json: JSON.stringify(toolUse.input) }],
        }
      : {
          start: { type: 'text', text: '' },
          whole: { type: 'text', text },
          deltas: wordsOf(text).map((word) => ({ type: 'text_delta', text: word })),
        },
  ]
  const stopReason = toolUse ? 'tool_use' : 'end_turn'
  const message = { id: `msg_${crypto.randomUUID()}`, type: 'message', role: 'assistant', model: 'fake' }
  const ending = { stop_reason: stopReason, stop_sequence: null }
  const messageUsage = anthropicUsageOf(script.cache)
  if (!request.stream)
    return Response.json({ ...message, content: blocks.map(({ whole }) => whole), ...ending, usage: messageUsage })
  const stream = new ReadableStream({
    start: async (controller) => {
      const send = (data: Parameters<typeof typedEventOf>[0]) => controller.enqueue(typedEventOf(data))
      send({ type: 'message_start', message: { ...message, content: [], usage: messageUsage } })
      for (const [index, block] of blocks.entries()) {
        send({ type: 'content_block_start', index, content_block: block.start })
        for (const delta of block.deltas) {
          await Bun.sleep(script.wordDelayMilliseconds ?? wordDelayMilliseconds)
          send({ type: 'content_block_delta', index, delta })
        }
        send({ type: 'content_block_stop', index })
      }
      send({ type: 'message_delta', delta: ending, usage: messageUsage })
      send({ type: 'message_stop' })
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
}

const listedModelIds = [
  'gpt-5',
  'gpt-5-mini',
  'gpt-5-nano',
  'gpt-6.1-sol',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'mistral-large-latest',
  'mistral-medium-latest',
  'mistral-small-latest',
  'codestral-latest',
  'grok-4.7',
  'grok-4.3',
  'grok-code-fast',
  'anthropic/claude-opus-5.5',
  'anthropic/claude-sonnet-5.5',
  'anthropic/claude-haiku-5.5',
  'moonshotai/kimi-k3',
]
export const fakeAgentLlm = { model: 'openai/mistral/codestral-latest' }

const refusedKeyOf = (key: string) => ({
  error: {
    message: `Incorrect API key provided: ${key.slice(0, 3)}****${key.slice(-4)}.`,
    type: 'invalid_request_error',
    param: null,
    code: 'invalid_api_key',
  },
})

const routeOf = async (route: FakeRoute = unsureRoute) => {
  if (route === 'fail') return undefined
  if (route === 'slow') await Bun.sleep(slowRouteMilliseconds)
  return route === 'slow' ? unsureRoute : route
}
const currentClaudeRejectionOf = ({ temperature, thinking }: { temperature?: number; thinking?: { type?: string } }) =>
  temperature !== undefined
    ? 'temperature is not supported on this model'
    : thinking?.type === 'enabled' || thinking?.type === 'disabled'
      ? `thinking.type ${thinking.type} is not supported on this model, use adaptive thinking and effort`
      : undefined
const invalidRequestOf = (message: string) =>
  Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 })
const classifierDownOf = { error: { message: 'Classifier down', type: 'server_error' } }
const scriptedRouteOf = (script: FakeLlmScript | undefined, request: object) =>
  JSON.stringify(request).includes('Subagent task') ? script?.delegateRoute : script?.route
const isSubagentCall = (request: CompletionRequest, script: FakeLlmScript) => {
  const firstPrompt = JSON.stringify(request.messages?.find((message) => message.role === 'user') ?? '')
  return (script.steps ?? []).some(
    (step) => 'tool' in step && step.tool === 'delegate' && firstPrompt.includes(String(step.arguments?.task)),
  )
}

export const createFakeLlm = (
  scriptOf: (
    request: Request,
    isClassifier: boolean,
    prompt?: string,
  ) => FakeLlmScript | undefined | Promise<FakeLlmScript | undefined>,
  { wordDelayMilliseconds = streamedWordDelayMilliseconds }: { wordDelayMilliseconds?: number } = {},
) =>
  new Hono()
    .get('/v1/models', (context) =>
      context.json({
        object: 'list',
        data: listedModelIds.map((id) => ({
          id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'fake',
        })),
      }),
    )
    .post('/v1/messages/count_tokens', async (context) =>
      (await context.req.text()).includes('$count-fails')
        ? context.json({ type: 'error', error: { type: 'api_error', message: 'Counting failed' } }, 500)
        : context.json({ input_tokens: 1 }),
    )
    .post('/v1/messages', async (context) => {
      const request = await context.req.json<AnthropicRequest>()
      const rejection = currentClaudeRejectionOf(request)
      if (rejection) return invalidRequestOf(rejection)
      const prompt = request.messages?.findLast((message) => message.role === 'user' && promptTextOf(message.content))
      if (request.tools?.some((tool) => tool.type?.startsWith('web_search')))
        return webSearchReplyOf(prompt ? promptTextOf(prompt.content) : '')
      return anthropicReplyOf(
        request,
        (await scriptOf(context.req.raw, false, prompt && promptTextOf(prompt.content))) ?? {},
        wordDelayMilliseconds,
      )
    })
    .post('/v1/systemone', async (context) => {
      const route = await routeOf(scriptedRouteOf(await scriptOf(context.req.raw, true), await context.req.json()))
      if (!route) return context.json(classifierDownOf, 500)
      const confidence = decisionConfidenceOf(route.confidence)
      return context.json({
        answers: {
          tier: { type: 'choice', choice: route.tier, confidence },
          effort: { type: 'choice', choice: route.effort, confidence },
        },
        usage: { input_tokens: 40, output_tokens: 0 },
      })
    })
    .post('/v1/chat/completions', async (context) => {
      const key = context.req.header('authorization')?.replace(/^Bearer /, '') ?? ''
      if (key.includes('refused')) return context.json(refusedKeyOf(key), 401)
      const request = await context.req.json<CompletionRequest>()
      const rejection = request.model?.startsWith('anthropic/') && currentClaudeRejectionOf(request)
      if (rejection) return invalidRequestOf(rejection)
      if (JSON.stringify(request.messages).includes('$too-long'))
        return context.json(
          {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'prompt is too long: 210000 tokens > 200000 maximum' },
          },
          400,
        )
      const sharedScript = (await scriptOf(context.req.raw, Boolean(request.response_format))) ?? {}
      const lastPrompt = JSON.stringify(request.messages?.findLast((message) => message.role === 'user')?.content ?? '')
      const promptedScript = sharedScript.whenPrompted?.find(({ includes }) => lastPrompt.includes(includes))?.script
      const chatScript = promptedScript ? { ...promptedScript, held: sharedScript.held } : sharedScript
      const script =
        !request.response_format && isSubagentCall(request, chatScript)
          ? { ...chatScript.subagents?.[request.model?.split('/').at(-1) ?? ''], held: chatScript.held }
          : chatScript
      if (request.response_format) {
        const route = await routeOf(scriptedRouteOf(script, request))
        if (!route) return context.json(classifierDownOf, 500)
        const { prose, ...fields } = route
        const json = JSON.stringify({ ...fields, reason: 'fake classification' })
        const answer = prose ? `Here is my routing decision: ${json} Let me know if you need more.` : json
        return context.json({
          ...completionOf({ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }, { usage }),
          object: 'chat.completion',
        })
      }
      const steps = script.steps ?? (script.command ? [{ command: script.command }] : [])
      const turnMessages = request.messages?.slice(request.messages.findLastIndex((message) => message.role === 'user'))
      const { summary } = chatScript
      const isCompacted =
        summary !== undefined &&
        request.messages?.some(
          (message) => message.role === 'user' && JSON.stringify(message.content).includes(summary),
        )
      const step =
        request.tools?.length && !isCompacted
          ? steps[turnMessages?.filter((message) => message.role === 'assistant').length ?? 0]
          : undefined
      if (step && 'fail' in step)
        return Response.json(
          { type: 'error', error: { type: 'overloaded_error', message: step.fail } },
          { status: 529 },
        )
      const taskId = [
        ...JSON.stringify(request.messages?.filter((message) => message.role === 'tool') ?? []).matchAll(
          /taskId=\\"([^"\\]+)/g,
        ),
      ].at(-1)?.[1]
      const toolCall = toolCallOf(
        step,
        request.tools?.map((tool) => tool.function.name),
        taskId,
      )
      const userMessages = String(request.messages?.filter((message) => message.role === 'user').length ?? 0)
      const text = toolCall
        ? (step?.say ?? '')
        : (!request.tools?.length && summary) ||
          (script.text ?? defaultText)
            .replace('$userMessages', userMessages)
            .replace('$reasoningEffort', request.reasoning_effort ?? 'none')
      const reasoning = step && 'think' in step ? step.think : ''
      const finishReason = toolCall ? 'tool_calls' : 'stop'
      const holdName = step?.hold ?? (toolCall ? undefined : script.hold)
      let isHeld = holdName !== undefined
      const holdOnce = async () => {
        if (isHeld) await script.held?.(holdName ?? '')
        isHeld = false
      }
      if (!request.stream)
        return context.json({
          ...completionOf(
            {
              message: { role: 'assistant', content: text, ...(toolCall && { tool_calls: [toolCall] }) },
              finish_reason: finishReason,
            },
            { usage },
          ),
          object: 'chat.completion',
        })
      const stream = new ReadableStream({
        start: async (controller) => {
          controller.enqueue(eventOf(completionOf({ delta: { role: 'assistant', content: '' }, finish_reason: null })))
          for (const [field, words] of [
            ['reasoning_content', wordsOf(reasoning)],
            ['content', wordsOf(text)],
          ] as const)
            for (const word of words) {
              await Bun.sleep(script.wordDelayMilliseconds ?? wordDelayMilliseconds)
              controller.enqueue(eventOf(completionOf({ delta: { [field]: word }, finish_reason: null })))
              await holdOnce()
            }
          await holdOnce()
          if (toolCall)
            controller.enqueue(eventOf(completionOf({ delta: { tool_calls: [toolCall] }, finish_reason: null })))
          controller.enqueue(eventOf(completionOf({ delta: {}, finish_reason: finishReason }, { usage })))
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    })
