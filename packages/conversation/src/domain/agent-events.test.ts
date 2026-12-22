import { expect, test } from 'bun:test'
import { agentActor, chatId } from '@spyria/kernel'
import {
  type AgentEvent,
  agentNotices,
  agentProjectionOf,
  contextUsageOf,
  executionStatusOf,
  expiredPromptNotice,
  hasOutlivedWait,
  isStoredAgentEvent,
  notReadyNoticeOf,
  reopenedTurnOutcomeOf,
  startFailureNoticeOf,
  streamedTextOf,
  subagentDelegationOf,
  toolCallIdOf,
  turnEndNoticeOf,
  turnEndPromptIdOf,
  unavailableNotices,
  waitingNotices,
} from './agent-events.ts'
import claudeCodeToolCalls from './claude-code-tool-calls.fixture.json'
import { messagesFromEvents } from './message-events.ts'
import {
  replyCountIn,
  type StreamedReply,
  storedStreamedReply,
  streamedReplyAfter,
  visibleStreamedReply,
} from './streamed-reply.ts'
import { acpUpdate } from './testing.ts'

test('a turn ends with a notice on error, or when it finished without any reply', () => {
  expect(turnEndNoticeOf('finished', true)).toBeUndefined()
  expect(turnEndNoticeOf('finished', false)).toBe(agentNotices.noReply)
  expect(turnEndNoticeOf('error', true)).toBe(agentNotices.stoppedWithError)
  expect(turnEndNoticeOf('error', false)).toBe(agentNotices.stoppedWithError)
})

test('a runtime that cannot be placed reads as no host, any other failure as could not start', () => {
  expect(agentNotices.couldNotStart).toBe('The agent could not start')
  expect(startFailureNoticeOf('no_host')).toBe(agentNotices.noHost)
  expect(startFailureNoticeOf('no_capacity')).toBe(agentNotices.noHost)
  expect(startFailureNoticeOf('no_image')).toBe("Spyria's runtime image is not built: run bun run agent:build")
  for (const failure of ['create_failed', 'start_failed', 'lost'])
    expect(startFailureNoticeOf(failure)).toBe(agentNotices.couldNotStart)
})

test('a local session waiting on its unplaced or offline machine reads as your machine is offline, and waits', () => {
  expect(notReadyNoticeOf({ state: 'host_offline' }, true)).toBe('Your machine is offline')
  expect(notReadyNoticeOf({ state: 'failed', failure: 'no_host' }, true)).toBe('Your machine is offline')
  expect(notReadyNoticeOf({ state: 'failed', failure: 'create_failed' }, true)).toBe(agentNotices.couldNotStart)
  expect(notReadyNoticeOf({ state: 'host_offline' }, false)).toBe(agentNotices.hostOffline)
  expect(notReadyNoticeOf({ state: 'failed', failure: 'no_host' }, false)).toBe(agentNotices.noHost)
  expect(waitingNotices).toContain(agentNotices.machineOffline)
})

test('a runtime waiting on a host that is online but too old reads as needing an update, from the profile for a member’s own machine and from Workspace settings for a shared host, and waits', () => {
  expect(startFailureNoticeOf('host_out_of_date')).toBe(
    'The runtime host needs an update: an Admin can update it in Workspace settings',
  )
  expect(notReadyNoticeOf({ state: 'failed', failure: 'host_out_of_date' }, false)).toBe(agentNotices.hostNeedsUpdate)
  expect(notReadyNoticeOf({ state: 'failed', failure: 'host_out_of_date' }, true)).toBe(
    'Your machine needs an update: update it from your profile',
  )
  expect(waitingNotices).toContain(agentNotices.hostNeedsUpdate)
  expect(waitingNotices).toContain(agentNotices.machineNeedsUpdate)
})

test('a runtime whose host size used up its hours says why and who can change it, in the trial and after it, and waits', () => {
  expect(notReadyNoticeOf({ state: 'hours_used_up', reason: 'limit' }, false)).toBe(
    "This workspace used this month's runtime hours and its limit on extra hours. An Admin can raise the limit in Workspace settings › Plan and billing.",
  )
  expect(notReadyNoticeOf({ state: 'hours_used_up', reason: 'trial' }, false)).toBe(
    'This workspace used the runtime hours of its Team trial. More come with the first paid month: an Admin can see them in Workspace settings › Plan and billing.',
  )
  expect(waitingNotices).toContain(agentNotices.runtimeHoursUsedUp)
  expect(notReadyNoticeOf({ state: 'hours_used_up', reason: 'unpaid' }, false)).toBe(
    "This workspace used this month's runtime hours, and its extra hours are paused until the last invoice of extra hours is paid. An Admin can pay it from Workspace settings › Plan and billing.",
  )
  expect(waitingNotices).toContain(agentNotices.trialRuntimeHoursUsedUp)
  expect(waitingNotices).toContain(agentNotices.unpaidRuntimeHoursUsedUp)
})

test('a prompt that waited an hour has outlived its wait, which counts unavailability and not a new session; the expiry notice answers it', () => {
  const sentAt = new Date('2026-10-28T09:00:00Z')
  expect(hasOutlivedWait({ createdAt: sentAt }, Date.parse('2026-10-28T09:59:59Z'))).toBe(false)
  expect(hasOutlivedWait({ createdAt: sentAt }, Date.parse('2026-10-28T10:00:00Z'))).toBe(true)
  expect(unavailableNotices).toContain(agentNotices.machineOffline)
  expect(unavailableNotices).not.toContain(agentNotices.newSession)
  expect(waitingNotices).not.toContain(expiredPromptNotice)
})

test('a turn end names its prompt only when spyria-agent sent one', () => {
  const turnEnd = (update: object) => ({ id: 'event', kind: 'ACPUpdate', timestamp: '', update })
  expect(turnEndPromptIdOf(turnEnd({ sessionUpdate: 'turn_end', stopReason: 'end_turn', promptId: 'prompt-1' }))).toBe(
    'prompt-1',
  )
  expect(turnEndPromptIdOf(turnEnd({ sessionUpdate: 'turn_end', stopReason: 'end_turn' }))).toBeUndefined()
  expect(turnEndPromptIdOf(turnEnd({ sessionUpdate: 'agent_message', promptId: 'prompt-1' }))).toBeUndefined()
})

const repliesOf =
  (counts: Record<string, number>) =>
  (promptId: string): number =>
    counts[promptId] ?? 0

test('replies are counted per prompt from the chat’s own messages', () => {
  const chatMessages = [
    { replyToId: null },
    { replyToId: 'first' },
    { replyToId: 'first' },
    { replyToId: null },
    { replyToId: 'second' },
  ]
  expect(['first', 'second', 'third'].map(replyCountIn(chatMessages))).toEqual([2, 1, 0])
})

test('deltas of one prompt append to the streamed reply until a stored reply of that prompt arrives', () => {
  let streamed: StreamedReply = null
  streamed = streamedReplyAfter(streamed, { promptId: 'first', text: 'Understood, ' }, repliesOf({}))
  streamed = streamedReplyAfter(streamed, { promptId: 'first', text: 'working' }, repliesOf({}))
  expect(visibleStreamedReply(streamed, repliesOf({}))).toMatchObject({
    promptId: 'first',
    text: 'Understood, working',
  })
  expect(visibleStreamedReply(streamed, repliesOf({ first: 1 }))).toBeNull()
  expect(visibleStreamedReply(streamed, repliesOf({ other: 1 }))).not.toBeNull()
})

test('a delta after a stored reply, or for another prompt, starts a new streamed reply', () => {
  const afterToolCall = streamedReplyAfter(
    { promptId: 'first', text: 'Running it.', repliesAtStart: 0 },
    { promptId: 'first', text: 'Done' },
    repliesOf({ first: 1 }),
  )
  expect(afterToolCall).toEqual({ promptId: 'first', text: 'Done', repliesAtStart: 1 })
  expect(visibleStreamedReply(afterToolCall, repliesOf({ first: 1 }))?.text).toBe('Done')
  expect(
    streamedReplyAfter(afterToolCall, { promptId: 'second', text: 'Understood, ' }, repliesOf({ first: 2 })),
  ).toEqual({ promptId: 'second', text: 'Understood, ', repliesAtStart: 0 })
})

test('a stored frame hides a delta that reached the browser after its stored reply, and the next delta starts afresh', () => {
  const streamed = streamedReplyAfter(null, { promptId: 'first', text: 'Understood, working on ' }, repliesOf({}))
  const late = streamedReplyAfter(streamed, { promptId: 'first', text: 'it.' }, repliesOf({ first: 1 }))
  expect(visibleStreamedReply(late, repliesOf({ first: 1 }))?.text).toBe('it.')
  const isAnswer = (messageId: string) => messageId === 'answer'
  const lateStored = storedStreamedReply(late, { promptId: 'first', storedId: 'answer' })
  expect(visibleStreamedReply(lateStored, repliesOf({ first: 1 }), isAnswer)).toBeNull()

  const stored = storedStreamedReply(streamed, { promptId: 'first', storedId: 'answer' })
  expect(visibleStreamedReply(stored, repliesOf({}), () => false)?.text).toBe('Understood, working on ')
  expect(visibleStreamedReply(stored, repliesOf({ first: 1 }), isAnswer)).toBeNull()
  expect(streamedReplyAfter(stored, { promptId: 'first', text: 'Next' }, repliesOf({})).text).toBe('Next')
  expect(storedStreamedReply(stored, { promptId: 'second', storedId: 'other' })).toBe(stored)
})

test('a snapshot frame replaces the streamed text, and an empty stream shows nothing', () => {
  const resumed = streamedReplyAfter(
    { promptId: 'first', text: 'stale', repliesAtStart: 0 },
    { promptId: 'first', text: 'Understood, working ', isSnapshot: true },
    repliesOf({}),
  )
  expect(resumed.text).toBe('Understood, working ')
  expect(visibleStreamedReply(null, repliesOf({}))).toBeNull()
  expect(visibleStreamedReply({ promptId: 'first', text: '', repliesAtStart: 0 }, repliesOf({}))).toBeNull()
})

test('reasoning frames stream as reasoning, and the answer text after them starts afresh', () => {
  const reasoning = streamedReplyAfter(null, { promptId: 'first', text: 'Weighing', isReasoning: true }, repliesOf({}))
  expect(streamedReplyAfter(reasoning, { promptId: 'first', text: ' it', isReasoning: true }, repliesOf({}))).toEqual({
    promptId: 'first',
    text: 'Weighing it',
    repliesAtStart: 0,
    isReasoning: true,
  })
  expect(streamedReplyAfter(reasoning, { promptId: 'first', text: 'Answer' }, repliesOf({}))).toEqual({
    promptId: 'first',
    text: 'Answer',
    repliesAtStart: 0,
  })
})

const storedEventsOf = (entries: readonly { event: AgentEvent; delegation?: object }[]) =>
  entries.map(({ event, delegation }, index) => ({
    workspaceId: 'workspace-acme',
    chatId: 'chat-research',
    id: event.id,
    seq: index + 1,
    type: 'agent.event',
    actor: agentActor(chatId('chat-research'), null),
    payload: { replyToId: 'prompt-1', event, ...(delegation && { delegation }) },
    createdAt: new Date(Date.parse('2026-10-12T17:56:00Z') + index * 1000),
  }))
const toolCallUpdate = (seq: number, toolCallId: string, status: string, fields: Record<string, unknown>) =>
  acpUpdate(seq, {
    sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update',
    toolCallId,
    status,
    rawInput: {},
    ...fields,
  })

test('Claude Code edits, reads and Spyria tools get their step types, a subagent’s calls keep their ids inside its group, and its messages stay out of the chat', () => {
  const subagent = { id: 'conversation-1:toolu_task', model: '', modelName: '', task: '' }
  const diff = [{ type: 'diff', path: '/workspace/project/notes.md', oldText: null, newText: 'one\ntwo\n' }]
  const write = { title: 'Write notes.md', kind: 'edit', content: diff }
  const mcp = { title: 'mcp__tools__fake-whoami', kind: 'other' }
  const stored = storedEventsOf([
    { event: toolCallUpdate(1, 'toolu_write', 'pending', write), delegation: subagent },
    { event: toolCallUpdate(2, 'toolu_write', 'completed', write), delegation: subagent },
    { event: acpUpdate(6, { sessionUpdate: 'agent_message', text: 'Subagent notes' }), delegation: subagent },
    {
      event: toolCallUpdate(3, 'toolu_read', 'pending', {
        title: 'Read notes.md',
        kind: 'read',
        rawInput: { file_path: '/workspace/project/notes.md' },
      }),
    },
    { event: toolCallUpdate(4, 'toolu_mcp', 'pending', mcp) },
    { event: toolCallUpdate(5, 'toolu_mcp', 'completed', { ...mcp, rawOutput: 'you are bob' }) },
  ])
  expect(messagesFromEvents(stored).map(({ id, step }) => ({ id, step }))).toEqual([
    {
      id: 'conversation-1:toolu_write',
      step: {
        type: 'file',
        operation: 'create',
        path: 'notes.md',
        added: 2,
        removed: 0,
        diff: [
          { kind: 'added', text: 'one' },
          { kind: 'added', text: 'two' },
        ],
        delegation: subagent,
      },
    },
    {
      id: 'conversation-1:toolu_read',
      step: { type: 'file', operation: 'read', path: 'notes.md', added: 0, removed: 0, diff: [] },
    },
    {
      id: 'conversation-1:toolu_mcp',
      step: { type: 'tool', name: 'whoami (fake)', arguments: '{}', result: 'you are bob' },
    },
  ])
})

test('a Codex command and a Spyria tool call start in progress and finish with Codex’s output shapes', () => {
  const command = { title: 'echo hello', kind: 'execute', rawInput: { command: 'echo hello' } }
  const mcp = {
    title: 'mcp.spyria.fake-whoami',
    kind: 'execute',
    rawInput: { server: 'spyria', tool: 'fake-whoami', arguments: { verbose: true } },
  }
  const stored = storedEventsOf([
    { event: toolCallUpdate(1, 'call_command', 'in_progress', command) },
    {
      event: toolCallUpdate(2, 'call_command', 'completed', {
        ...command,
        rawOutput: { formatted_output: 'hello\n', exit_code: 0 },
      }),
    },
    { event: toolCallUpdate(3, 'call_mcp', 'in_progress', mcp) },
    {
      event: toolCallUpdate(4, 'call_mcp', 'completed', {
        ...mcp,
        rawOutput: { result: { content: [{ type: 'text', text: 'you are bob' }] }, error: null },
      }),
    },
  ])
  expect(messagesFromEvents(stored).map(({ id, step }) => ({ id, step }))).toEqual([
    {
      id: 'conversation-1:call_command',
      step: {
        type: 'command',
        command: 'echo hello',
        exitCode: 0,
        durationMilliseconds: 1000,
        output: 'hello\n',
        truncatedLines: 0,
      },
    },
    {
      id: 'conversation-1:call_mcp',
      step: { type: 'tool', name: 'whoami (fake)', arguments: '{"verbose":true}', result: 'you are bob' },
    },
  ])
})

test('a real Claude Code sequence of pending then completed or failed calls ends with the final titles and inputs, every step done, its commands’ exit codes marked derived since Claude Code sends none', () => {
  const steps = messagesFromEvents(storedEventsOf(claudeCodeToolCalls.map((event) => ({ event })))).map(
    ({ id, step }) => ({ id, step }),
  )
  expect(steps).toMatchObject([
    {
      id: 'conversation-1:toolu_01BawE7ZV28RVEVNShsEA3Uj',
      step: {
        type: 'command',
        command: 'ls -la /workspace/project && git -C /workspace/project log --oneline -5 2>&1 | head -20',
        exitCode: 0,
        isExitCodeDerived: true,
        output: expect.stringContaining('total 0'),
      },
    },
    {
      id: 'conversation-1:toolu_01Uietr3ZHknr6fdX1vUGHgR',
      step: {
        type: 'command',
        command: expect.stringMatching(/^cat \/workspace\/project\/CLAUDE\.md/),
        exitCode: 1,
        isExitCodeDerived: true,
        output: 'Exit code 1',
      },
    },
    {
      id: 'conversation-1:toolu_01V5JoN21hHzqnuw2hL9qAoH',
      step: {
        type: 'command',
        command: expect.stringMatching(/^which python3 node npx/),
        exitCode: 0,
        isExitCodeDerived: true,
      },
    },
    {
      id: 'conversation-1:toolu_01MNfMCpA947uCwubk6pYiyY',
      step: { type: 'tool', name: 'Skill dataviz', arguments: '', result: 'Launching skill: dataviz' },
    },
    {
      id: 'conversation-1:toolu_01NfP88BRpnXgBEEvbHgVRvJ',
      step: {
        type: 'file',
        operation: 'read',
        path: '/tmp/claude-10001/bundled-skills/2.1.220/4fd2f3caa0d4a7094ca0b32256511d63/dataviz/references/palette.md',
      },
    },
  ])
  expect(steps).toHaveLength(5)
  for (const { step } of steps) expect(JSON.stringify(step)).not.toContain('"exitCode":null')
})

test('a Skill call is titled with its skill from the final event, with its args and no raw input', () => {
  const skillCall = (seq: number, status: string, rawInput: object) =>
    toolCallUpdate(seq, 'toolu_skill', status, { title: 'Skill', kind: 'other', rawInput })
  const [skillStep] = messagesFromEvents(
    storedEventsOf([
      { event: skillCall(1, 'pending', {}) },
      { event: skillCall(2, 'completed', { skill: 'dataviz', args: 'a bar chart of sales' }) },
    ]),
  )
  expect(skillStep?.step).toMatchObject({ type: 'tool', name: 'Skill dataviz', arguments: 'a bar chart of sales' })
  expect(JSON.stringify(skillStep?.step)).not.toContain('"skill"')
})

test('a spyria-agent sequence projects text, a thought with its duration, steps merged by their final call, and a turn end', () => {
  const diff = { type: 'diff', path: '/workspace/project/app.ts', oldText: 'one', newText: 'two' }
  const edit = {
    toolCallId: 'edit-1',
    title: 'Edit app.ts',
    kind: 'edit',
    rawInput: { file_path: '/workspace/project/app.ts' },
  }
  const messages = messagesFromEvents(
    storedEventsOf(
      [
        acpUpdate(1, { sessionUpdate: 'session_started', sessionId: 's1', resumeFailed: false }),
        acpUpdate(2, { sessionUpdate: 'agent_thought', text: 'Plan it.', durationMilliseconds: 1500 }),
        acpUpdate(3, { sessionUpdate: 'tool_call', ...edit, title: 'Edit', status: 'pending', rawInput: {} }, false),
        acpUpdate(4, { sessionUpdate: 'tool_call_update', ...edit, status: 'completed', content: [diff] }),
        acpUpdate(5, { sessionUpdate: 'agent_message', text: 'Done.' }),
        acpUpdate(6, { sessionUpdate: 'turn_end', stopReason: 'end_turn' }),
      ].map((event) => ({ event })),
    ),
  )
  expect(messages.map(({ id, kind, body, step }) => ({ id, kind, body, step }))).toMatchObject([
    { id: 'conversation-1:2', kind: 'step', step: { type: 'thought', text: 'Plan it.', durationMilliseconds: 1500 } },
    {
      id: 'conversation-1:edit-1',
      kind: 'step',
      step: { type: 'file', operation: 'edit', path: 'app.ts', added: 1, removed: 1 },
    },
    { id: 'conversation-1:5', kind: 'agent', body: 'Done.' },
  ])
})

test('Pi’s read, write and edit calls carry their path in rawInput.path, and a write creates the file', () => {
  const stepOf = (title: string, kind: string, rawInput: Record<string, unknown>) =>
    agentProjectionOf(acpUpdate(3, { sessionUpdate: 'tool_call', toolCallId: 't', title, kind, rawInput }))
  const path = '/workspace/project/notes.md'
  expect(stepOf('read', 'read', { path })).toMatchObject({
    step: { type: 'file', operation: 'read', path: 'notes.md' },
  })
  expect(stepOf('write', 'edit', { path, content: 'one' })).toMatchObject({
    step: { type: 'file', operation: 'create', path: 'notes.md' },
  })
  expect(stepOf('edit', 'edit', { path, oldText: 'one', newText: 'two' })).toMatchObject({
    step: { type: 'file', operation: 'edit', path: 'notes.md' },
  })
})

test('events the agent no longer held when Spyria reconnected are stored as a notice saying steps may be missing', () => {
  const lost = acpUpdate(7, { sessionUpdate: 'events_lost', count: 3 })
  expect(isStoredAgentEvent(lost)).toBe(true)
  expect(agentProjectionOf(lost)).toEqual({ type: 'message', body: agentNotices.eventsLost, kind: 'notice' })
})

test('a spyria-agent turn ends finished or in error, a cancelled turn end ends nothing, and a failed resume says so', () => {
  const turnEnd = (stopReason: string) => agentProjectionOf(acpUpdate(9, { sessionUpdate: 'turn_end', stopReason }))
  expect(turnEnd('end_turn')).toEqual({ type: 'turn-end', outcome: 'finished' })
  expect(turnEnd('error')).toEqual({ type: 'turn-end', outcome: 'error' })
  expect(turnEnd('cancelled')).toBeUndefined()
  expect(agentProjectionOf(acpUpdate(1, { sessionUpdate: 'session_started', resumeFailed: true }))).toEqual({
    type: 'message',
    body: agentNotices.newSession,
    kind: 'notice',
  })
  expect(agentProjectionOf(acpUpdate(1, { sessionUpdate: 'session_started', resumeFailed: false }))).toBeUndefined()
  expect(agentProjectionOf(acpUpdate(2, { sessionUpdate: 'error', message: 'Authentication required' }))).toEqual({
    type: 'step',
    step: { type: 'error', message: 'Authentication required' },
  })
})

test('spyria-agent chunks stream and are never stored, while completed items and tool calls are', () => {
  const chunk = (sessionUpdate: string, text: string) =>
    acpUpdate(3, { sessionUpdate, content: { type: 'text', text } }, false)
  expect(streamedTextOf(chunk('agent_message_chunk', 'Hi'))).toEqual({ text: 'Hi', isReasoning: false })
  expect(streamedTextOf(chunk('agent_thought_chunk', 'Hm'))).toEqual({ text: 'Hm', isReasoning: true })
  expect(streamedTextOf(acpUpdate(4, { sessionUpdate: 'turn_end' }))).toBeUndefined()
  const isStored = (update: Record<string, unknown>, completed: boolean) =>
    isStoredAgentEvent(acpUpdate(5, update, completed))
  expect(isStored({ sessionUpdate: 'agent_message_chunk' }, false)).toBe(false)
  expect(isStored({ sessionUpdate: 'tool_call' }, false)).toBe(true)
  expect(isStored({ sessionUpdate: 'tool_call_update' }, false)).toBe(false)
  expect(isStored({ sessionUpdate: 'tool_call_update' }, true)).toBe(true)
  expect(isStored({ sessionUpdate: 'turn_end' }, true)).toBe(true)
  expect(isStored({ sessionUpdate: 'plan' }, true)).toBe(false)
})

test('a usage update gives the context size and window an ACP adapter reported, and is never stored', () => {
  const usage = (fields: Record<string, unknown>) => acpUpdate(6, { sessionUpdate: 'usage_update', ...fields })
  expect(contextUsageOf(usage({ used: 53_000, size: 200_000 }))).toEqual({ tokens: 53_000, window: 200_000 })
  expect(contextUsageOf(usage({ used: 53_000, size: 0 }))).toEqual({ tokens: 53_000, window: null })
  expect(contextUsageOf(usage({ used: 53_000 }))).toEqual({ tokens: 53_000, window: null })
  expect(contextUsageOf(usage({ used: 0, size: 200_000 }))).toBeUndefined()
  expect(contextUsageOf(acpUpdate(7, { sessionUpdate: 'turn_end', used: 53_000 }))).toBeUndefined()
  expect(isStoredAgentEvent(usage({ used: 53_000, size: 200_000 }))).toBe(false)
})

test('answered and closed questions are stored as one question step each, live questions are not', () => {
  const question = {
    questionId: 'q1',
    toolCallId: 'ask-1',
    kind: 'question' as const,
    questions: [{ id: 'question_0', text: 'Which?', options: [], multi: false, free: true }],
  }
  expect(isStoredAgentEvent(acpUpdate(1, { sessionUpdate: 'question', ...question }, false))).toBe(false)
  const answered = acpUpdate(2, { sessionUpdate: 'question_answered', ...question, answers: {}, answeredBy: 'm1' })
  const closed = acpUpdate(3, {
    sessionUpdate: 'question_closed',
    kind: 'question',
    questionId: 'q2',
    reason: 'stopped',
  })
  expect([answered, closed].every(isStoredAgentEvent)).toBe(true)
  expect(agentProjectionOf(answered)).toEqual({
    type: 'step',
    step: { type: 'question', ...question, answers: {}, answeredBy: 'm1' },
  })
  expect(agentProjectionOf(closed)).toEqual({
    type: 'step',
    step: { type: 'question', kind: 'question', questionId: 'q2', closed: 'stopped' },
  })
})

test('a spyria-agent tool call made while a Task call is open belongs to its subagent, whatever the Task is titled', () => {
  const task = acpUpdate(
    3,
    { sessionUpdate: 'tool_call', toolCallId: 'task-1', title: 'Explore the repo', kind: 'think', status: 'pending' },
    false,
  )
  const taskStep = agentProjectionOf(
    acpUpdate(4, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'task-1',
      title: 'Explore the repo',
      kind: 'think',
      status: 'in_progress',
      rawInput: { description: 'Explore the repo', subagent_type: 'Explore' },
    }),
  )
  expect(taskStep).toMatchObject({ type: 'step', step: { type: 'tool', name: 'Task', result: null } })
  const open = [{ id: 'conversation-1:task-1', step: (taskStep && 'step' in taskStep ? taskStep.step : null) ?? null }]
  const child = acpUpdate(5, { sessionUpdate: 'tool_call', toolCallId: 'child-1', title: 'ls', kind: 'execute' }, false)
  expect(toolCallIdOf(child)).toBe('conversation-1:child-1')
  expect(subagentDelegationOf(child, open)).toMatchObject({ id: 'conversation-1:task-1' })
  expect(subagentDelegationOf(task, open)).toBeUndefined()
  const finished = [
    { id: 'conversation-1:task-1', step: { type: 'tool', name: 'Task', arguments: '{}', result: 'Done' } },
  ]
  expect(subagentDelegationOf(child, finished as typeof open)).toBeUndefined()
  expect(subagentDelegationOf(acpUpdate(6, { sessionUpdate: 'agent_message', text: 'Hi' }), open)).toBeUndefined()
})

test.each([
  [{ sessionUpdate: 'turn_end', stopReason: 'end_turn' }, 'finished'],
  [{ sessionUpdate: 'turn_end', stopReason: 'cancelled' }, 'paused'],
  [{ sessionUpdate: 'turn_end', stopReason: 'error' }, 'error'],
  [{ sessionUpdate: 'error', message: 'boom' }, 'error'],
  [{ sessionUpdate: 'agent_message', text: 'Hi' }, undefined],
])('a subagent event %o ends its execution as %s', (update, status) => {
  expect(executionStatusOf(acpUpdate(1, update))).toBe(status)
})

test.each([
  ['running', undefined],
  ['finished', 'finished'],
  ['paused', 'finished'],
  ['error', 'error'],
] as const)('a reopened turn that spyria-agent reports %s closes as %s', (executionStatus, outcome) => {
  expect(reopenedTurnOutcomeOf(executionStatus)).toBe(outcome)
})

test('a failed setup script is stored and shown as a notice with its exit code and last output lines', () => {
  const setupFailed = acpUpdate(1, {
    sessionUpdate: 'setup_failed',
    command: 'sh .spyria/setup.sh',
    exitCode: 127,
    output: 'installing\ntool: not found',
  })
  expect(isStoredAgentEvent(setupFailed)).toBe(true)
  expect(agentProjectionOf(setupFailed)).toEqual({
    type: 'message',
    body: 'The setup command "sh .spyria/setup.sh" failed with exit code 127; the session started anyway.\ninstalling\ntool: not found',
    kind: 'notice',
  })
})

test('a setup script stopped by its time limit is shown as a notice with the limit and its last output lines', () => {
  const setupTimedOut = acpUpdate(1, {
    sessionUpdate: 'setup_failed',
    command: 'sh .spyria/setup.sh',
    timeoutMinutes: 45,
    output: 'downloading',
  })
  expect(agentProjectionOf(setupTimedOut)).toEqual({
    type: 'message',
    body: 'The setup command "sh .spyria/setup.sh" did not finish within 45 minutes and was stopped; the session started anyway.\ndownloading',
    kind: 'notice',
  })
})

test('a prompt waiting while Spyria starts a stopped runtime host says the host is starting, and waits', () => {
  expect(notReadyNoticeOf({ state: 'host_starting' }, false)).toBe(
    'Starting the runtime host: this takes about a minute',
  )
  expect(waitingNotices).toContain(agentNotices.hostStarting)
  expect(unavailableNotices).toContain(agentNotices.hostStarting)
})
