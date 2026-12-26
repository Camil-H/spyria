import { expect, test } from 'bun:test'
import { acme, alice, bob, createMockSnapshot, lee, type Snapshot } from '@spyria/db'
import {
  chatId,
  defaultDevLoopRules,
  directChatIdOfPair,
  messageId,
  minimumHostProtocol,
  runtimeHostId,
  runtimeId,
} from '@spyria/kernel'
import { cancelledTaskOf, stillRunningOf, taskProgressOf } from '../domain/delegation.ts'
import { type DevLoopStep, newDevLoop, restarted, stopped } from '../domain/dev-loop.ts'
import type { RunsOn } from '../domain/session-routing.ts'
import {
  type ConversationItem,
  type ConversationMessage,
  durationLabelOf,
  getConversation,
} from './get-conversation.ts'

const research = chatId('chat-research')
const prompt = messageId('message-prompt')

const turnStart = Date.UTC(2026, 9, 1, 9, 0)
type StepRow = Snapshot['messages'][number]['step']
const replyRow = (
  seq: number,
  kind: 'agent' | 'step' | 'notice',
  fields: { body?: string; step?: StepRow; at?: number; replyToId?: string | null } = {},
) => ({
  id: messageId(`message-${seq}`),
  workspaceId: acme,
  chatId: research,
  seq,
  kind,
  authorId: null,
  body: fields.body ?? kind,
  attachments: [],
  step: fields.step ?? null,
  replyToId: fields.replyToId === undefined ? prompt : fields.replyToId === null ? null : messageId(fields.replyToId),
  threadRootId: null,
  quotedMessageId: null,
  createdAt: new Date(turnStart + (fields.at ?? seq) * 1000).toISOString(),
  editedAt: null,
  deletedAt: null,
  pickedUpAt: null,
  needsReply: false,
})
const withResearch = (snapshot: Snapshot, fields: Partial<Snapshot['chats'][number]>): Snapshot => ({
  ...snapshot,
  chats: snapshot.chats.map((chat) => (chat.id === research ? { ...chat, ...fields } : chat)),
})
const viewOf = (snapshot: Snapshot, { viewer = alice, chat = research } = {}) =>
  getConversation(acme, chat, viewer)(snapshot)

const snapshotWith = ({ turn, waiting }: { turn: boolean; waiting: boolean }): Snapshot => {
  const snapshot = withResearch(createMockSnapshot(), { agentTurnMessageId: turn ? prompt : null })
  const promptRow = {
    ...replyRow(1, 'agent', { body: 'Find the latest pricing', at: 0, replyToId: null }),
    id: prompt,
    kind: 'member' as const,
    authorId: alice,
    needsReply: waiting,
  }
  return { ...snapshot, messages: [...snapshot.messages, promptRow] }
}
const activityOf = (state: { turn: boolean; waiting: boolean }) => {
  const conversation = viewOf(snapshotWith(state))
  return { isAgentWorking: conversation?.isAgentWorking, activeTurnId: conversation?.activeTurnId }
}

test('the agent works while the chat has an active turn or a prompt waiting for its turn; Stop needs the turn', () => {
  expect(activityOf({ turn: false, waiting: false })).toEqual({ isAgentWorking: false, activeTurnId: null })
  expect(activityOf({ turn: true, waiting: false })).toEqual({ isAgentWorking: true, activeTurnId: prompt })
  expect(activityOf({ turn: false, waiting: true })).toEqual({ isAgentWorking: true, activeTurnId: null })
  expect(activityOf({ turn: true, waiting: true })).toEqual({ isAgentWorking: true, activeTurnId: prompt })
})

test('a prompt shows as queued, and only its author can edit or delete it, until the agent picks it up', () => {
  const promptSeenBy = (viewerId: typeof alice, pickedUpAt: string | null = null) => {
    const snapshot = snapshotWith({ turn: false, waiting: true })
    const messages = snapshot.messages.map((message) => (message.id === prompt ? { ...message, pickedUpAt } : message))
    const shown = viewOf({ ...snapshot, messages }, { viewer: viewerId })?.items.find(
      (item) => item.type === 'message' && item.message.id === prompt,
    )
    return shown?.type === 'message' && { isQueued: shown.message.isQueued, canEdit: shown.message.canEdit }
  }
  expect(promptSeenBy(alice)).toEqual({ isQueued: true, canEdit: true })
  expect(promptSeenBy(bob)).toEqual({ isQueued: true, canEdit: false })
  expect(promptSeenBy(alice, '2026-10-01T09:01:00.000Z')).toEqual({ isQueued: false, canEdit: false })
})

test('the chat is setting up while the setup command of the active turn runs, and no longer once it ended', () => {
  const isSettingUpWith = ({
    turn,
    exitCode,
    id = 'conversation-1:spyria-setup',
  }: {
    turn: boolean
    exitCode: number | null
    id?: string
  }) => {
    const snapshot = snapshotWith({ turn, waiting: false })
    const prompted = snapshot.messages.find((message) => message.id === prompt)
    if (!prompted) throw new Error('No prompt')
    const step = { type: 'command', command: 'sh .spyria/setup.sh', exitCode, durationMilliseconds: null, output: '' }
    const setup = {
      ...prompted,
      id: messageId(id),
      seq: 2,
      kind: 'step' as const,
      authorId: null,
      body: 'command',
      step,
      replyToId: prompt,
    }
    return viewOf({ ...snapshot, messages: [...snapshot.messages, setup] })?.isSettingUp
  }
  expect(isSettingUpWith({ turn: true, exitCode: null })).toBe(true)
  expect(isSettingUpWith({ turn: true, exitCode: 0 })).toBe(false)
  expect(isSettingUpWith({ turn: false, exitCode: null })).toBe(false)
  expect(isSettingUpWith({ turn: true, exitCode: null, id: 'conversation-1:toolu_1' })).toBe(false)
})

test('the read marker is behind until it reaches the newest message of the chat flow', () => {
  const snapshot = snapshotWith({ turn: false, waiting: false })
  const isBehindAt = (lastReadSeq: number | null) =>
    viewOf({
      ...snapshot,
      readMarkers: lastReadSeq === null ? [] : [{ workspaceId: acme, memberId: alice, chatId: research, lastReadSeq }],
    })?.isReadMarkerBehind
  expect(isBehindAt(null)).toBe(true)
  expect(isBehindAt(0)).toBe(true)
  expect(isBehindAt(1)).toBe(false)
})

const thought = { type: 'thought', text: 'Check the toolchain.', durationMilliseconds: 4000 } as const
const command = (exitCode: number | null) => ({
  type: 'command' as const,
  command: 'python3 --version',
  exitCode,
  durationMilliseconds: exitCode === null ? null : 1200,
  output: 'Python 3.12.3',
  truncatedLines: 0,
  thought,
})
const edit = { type: 'file', operation: 'edit', path: 'totals.ts', added: 2, removed: 1, diff: [] } as const
const conversationWith = (rows: Snapshot['messages'], isTurnActive = false) => {
  const snapshot = snapshotWith({ turn: isTurnActive, waiting: false })
  return viewOf({ ...snapshot, messages: [...snapshot.messages, ...rows] })
}
const messagesOf = (item: ConversationItem): ConversationMessage[] =>
  item.type === 'fold' ? item.items.flatMap(messagesOf) : [item.message]
const summaryOf = (item: ConversationItem): string =>
  item.type === 'fold'
    ? `fold ${item.leadIn ? `"${item.leadIn.body}" ` : ''}${item.label}: ${item.items.map((inner) => (inner.type === 'fold' ? `(${summaryOf(inner)})` : (inner.message.step?.type ?? inner.message.kind))).join(', ')}`
    : `${item.message.kind}${item.message.step ? ` ${item.message.step.type}` : ''}`
const itemSummaryOf = (conversation: ReturnType<typeof conversationWith>) => conversation?.items.map(summaryOf)

const foldIdsOf = (items: readonly ConversationItem[] = []): string[] =>
  items.flatMap((item) => (item.type === 'fold' ? [item.id, ...foldIdsOf(item.items)] : []))

test('an ended turn folds its steps into one line above the answer, with the thought before its command', () => {
  const conversation = conversationWith([
    replyRow(2, 'step', { step: command(0), at: 5 }),
    replyRow(3, 'step', { step: edit, at: 20 }),
    replyRow(4, 'agent', { body: 'Fixed.', at: 77 }),
  ])
  expect(itemSummaryOf(conversation)).toEqual([
    'member',
    'fold Worked for 1m 12s · 3 steps: thought, command, file',
    'agent',
  ])
  const [folded, unthought] = conversation?.items[1] ? messagesOf(conversation.items[1]) : []
  expect(folded?.step).toEqual(thought)
  expect(unthought?.step).not.toHaveProperty('thought')
})

test('text the agent wrote between steps splits their folds, and an ended turn folds all of it, in order, above the answer', () => {
  const conversation = conversationWith([
    replyRow(2, 'agent', { body: 'The bug is in the parser.\nThe test was wrong too.' }),
    replyRow(3, 'step', { step: { ...command(0), thought: undefined } }),
    replyRow(4, 'step', { step: edit }),
    replyRow(5, 'agent', { body: 'Fixed the parser, now the test, which expected the old totals.' }),
    replyRow(6, 'step', { step: edit, at: 8 }),
    replyRow(7, 'agent', { body: 'Fixed.', at: 10 }),
  ])
  expect(itemSummaryOf(conversation)).toEqual([
    'member',
    'fold Worked for 8s · 3 steps: agent, (fold Worked for 2s · 2 steps: command, file), agent, file',
    'agent',
  ])
  expect(conversation?.items[1] && messagesOf(conversation.items[1]).map((message) => message.body)).toEqual([
    'The bug is in the parser.\nThe test was wrong too.',
    'step',
    'step',
    'Fixed the parser, now the test, which expected the old totals.',
    'step',
  ])
})

test('a short line the agent writes right before its steps shows in full with their fold’s toggle, so it does not stand apart from them', () => {
  const rows = [
    replyRow(2, 'agent', { body: 'Let me check the config:' }),
    replyRow(3, 'step', { step: { ...command(0), thought: undefined } }),
    replyRow(4, 'step', { step: edit }),
  ]
  const running = conversationWith(
    [...rows, replyRow(5, 'step', { step: { ...command(null), thought: undefined } })],
    true,
  )
  expect(itemSummaryOf(running)).toEqual([
    'member',
    'fold "Let me check the config:" Working · 2 steps: command, file',
    'step command',
  ])
  const leadInFold = running?.items[1]
  expect(leadInFold?.type === 'fold' && leadInFold.leadIn?.body).toBe('Let me check the config:')
  const single = conversationWith([...rows.slice(0, 2), replyRow(4, 'agent', { body: 'Done.' })])
  expect(itemSummaryOf(single)).toEqual(['member', 'agent', 'step command', 'agent'])
  const long = conversationWith(
    [
      replyRow(2, 'agent', { body: 'Let me check the config.\nIt sets the totals.' }),
      ...rows.slice(1),
      replyRow(5, 'step', { step: { ...command(null), thought: undefined } }),
    ],
    true,
  )
  expect(itemSummaryOf(long)).toEqual(['member', 'agent', 'fold Working · 2 steps: command, file', 'step command'])
})

test('the thought behind the agent’s text goes with that text, into the fold it heads or just before it, never into the fold above', () => {
  const steps = [
    replyRow(2, 'step', { step: { ...command(0), thought: undefined } }),
    replyRow(3, 'step', { step: edit }),
  ]
  const after = [
    replyRow(5, 'step', { step: { ...command(0), thought: undefined } }),
    replyRow(6, 'step', { step: edit }),
    replyRow(7, 'step', { step: { ...command(null), thought: undefined } }),
  ]
  const leadIn = conversationWith(
    [...steps, replyRow(4, 'agent', { body: 'Now the tests.', step: thought }), ...after],
    true,
  )
  expect(itemSummaryOf(leadIn)).toEqual([
    'member',
    'fold Worked for 2s · 2 steps: command, file',
    'fold "Now the tests." Working · 3 steps: thought, command, file',
    'step command',
  ])
  const long = conversationWith(
    [
      ...steps,
      replyRow(4, 'agent', {
        body: 'The tests expect the old totals, so they change next.\nThen the docs.',
        step: thought,
      }),
      ...after,
    ],
    true,
  )
  expect(itemSummaryOf(long)).toEqual([
    'member',
    'fold Worked for 2s · 2 steps: command, file',
    'step thought',
    'agent',
    'fold Working · 2 steps: command, file',
    'step command',
  ])
})

test('a turn ended without a reply folds what came before the agent’s latest note, the note and the steps after it staying visible', () => {
  const conversation = conversationWith([
    replyRow(2, 'agent', { body: 'Looking.\nFirst the host side.' }),
    replyRow(3, 'step', { step: { ...command(0), thought: undefined } }),
    replyRow(4, 'step', { step: edit }),
    replyRow(5, 'agent', { body: 'Host side pushed. Now the server, which needs the new totals first.' }),
    replyRow(6, 'step', { step: edit, at: 65 }),
  ])
  expect(itemSummaryOf(conversation)).toEqual([
    'member',
    'fold Worked for 3s · 2 steps: agent, (fold Worked for 2s · 2 steps: command, file)',
    'agent',
    'step file',
  ])
  const note = conversation?.items[2]
  expect(note?.type === 'message' && note.message.body).toBe(
    'Host side pushed. Now the server, which needs the new totals first.',
  )
})

test('a running turn folds its finished steps under Working, its running step below the fold, and keeps the fold’s id once it ends', () => {
  const conversation = conversationWith([replyRow(2, 'step', { step: command(null) })], true)
  expect(itemSummaryOf(conversation)).toEqual(['member', 'step thought', 'step command'])
  const running = conversation?.items[2]
  expect(running?.type === 'message' && running.message.isRunning).toBe(true)
  const finishedSteps = [replyRow(2, 'step', { step: command(0) }), replyRow(3, 'step', { step: edit })]
  const working = conversationWith(
    [...finishedSteps, replyRow(4, 'step', { step: { ...command(null), thought: undefined } })],
    true,
  )
  expect(itemSummaryOf(working)).toEqual(['member', 'fold Working · 3 steps: thought, command, file', 'step command'])
  const thinkingWhileRunning = conversationWith([...finishedSteps, replyRow(4, 'step', { step: command(null) })], true)
  expect(itemSummaryOf(thinkingWhileRunning)).toEqual([
    'member',
    'fold Working · 3 steps: thought, command, file',
    'step thought',
    'step command',
  ])
  const ended = conversationWith([
    ...finishedSteps,
    replyRow(4, 'step', { step: { ...command(0), thought: undefined } }),
    replyRow(5, 'agent', { body: 'Done.' }),
  ])
  expect(itemSummaryOf(ended)).toEqual([
    'member',
    'fold Worked for 3s · 4 steps: thought, command, file, command',
    'agent',
  ])
  expect(foldIdsOf(working?.items)).toEqual([`${prompt}:0`])
  expect(foldIdsOf(ended?.items)).toEqual([`${prompt}:0`])
})

test('a single step stays a row, and a failed step stays out of the fold of the steps around it', () => {
  const single = conversationWith([
    replyRow(2, 'step', { step: { ...command(0), thought: undefined } }),
    replyRow(3, 'agent', { body: 'Done.' }),
  ])
  expect(itemSummaryOf(single)).toEqual(['member', 'step command', 'agent'])
  const failed = conversationWith([
    replyRow(2, 'step', { step: command(0) }),
    replyRow(3, 'step', { step: { type: 'error', message: 'boom' } }),
    replyRow(4, 'step', { step: edit }),
    replyRow(5, 'step', { step: { ...command(1), thought: undefined } }),
    replyRow(6, 'agent', { body: 'Worked around it.' }),
  ])
  expect(itemSummaryOf(failed)).toEqual([
    'member',
    'fold Worked for 1s · 2 steps: thought, command',
    'step error',
    'fold Worked for 2s · 2 steps: file, command',
    'agent',
  ])
  expect(foldIdsOf(failed?.items)).toEqual([`${prompt}:0`, `${prompt}:1`])
})

test('the error the interrupt causes is hidden in a stopped turn', () => {
  const stopped = conversationWith([
    replyRow(2, 'step', { step: edit }),
    replyRow(3, 'notice', { body: 'Stopped by Alice' }),
    replyRow(4, 'step', { step: { type: 'error', message: 'Tool call interrupted before completion.' } }),
  ])
  expect(itemSummaryOf(stopped)).toEqual(['member', 'step file', 'notice'])
})

test('a stop keeps the folds a hidden error split apart, under the same ids, inside the line that folds the ended turn', () => {
  const steps = [
    replyRow(2, 'step', { step: command(0) }),
    replyRow(3, 'step', { step: { type: 'error', message: 'boom' } }),
    replyRow(4, 'step', { step: edit }),
    replyRow(5, 'step', { step: { ...command(0), thought: undefined } }),
  ]
  const running = conversationWith(steps, true)
  const stopped = conversationWith([...steps, replyRow(6, 'notice', { body: 'Stopped by Alice' })])
  expect(itemSummaryOf(running)).toEqual([
    'member',
    'fold Worked for 1s · 2 steps: thought, command',
    'step error',
    'fold Working · 2 steps: file, command',
  ])
  expect(itemSummaryOf(stopped)).toEqual([
    'member',
    'fold Worked for 4s · 4 steps: (fold Worked for 1s · 2 steps: thought, command), (fold Worked for 2s · 2 steps: file, command)',
    'notice',
  ])
  expect(foldIdsOf(stopped?.items)).toEqual([`${prompt}:turn:0`, ...foldIdsOf(running?.items)])
})
test('a question stays out of the folds, answerable where it was asked, its answerer named', () => {
  const question = { type: 'question', questionId: 'q1', kind: 'question', answers: {}, answeredBy: alice } as const
  const conversation = conversationWith([
    replyRow(2, 'step', { step: command(0) }),
    replyRow(3, 'step', { step: question }),
    replyRow(4, 'step', { step: edit }),
    replyRow(6, 'step', { step: { ...question, questionId: 'q2' } }),
    replyRow(7, 'agent', { body: 'Done.' }),
  ])
  expect(itemSummaryOf(conversation)).toEqual([
    'member',
    'fold Worked for 1s · 2 steps: thought, command',
    'step question',
    'step file',
    'step question',
    'agent',
  ])
  const answered = conversation?.items[2]
  expect(answered?.type === 'message' && answered.message.answeredByName).toBe('Alice')
})

test('steps outside any turn, like migrated tool calls, are shown as they are', () => {
  const conversation = conversationWith([
    replyRow(2, 'step', { step: { ...command(null), thought: undefined }, replyToId: null }),
    replyRow(3, 'agent', { body: 'Done.', replyToId: null }),
  ])
  expect(itemSummaryOf(conversation)).toEqual(['member', 'step command', 'agent'])
  const legacy = conversation?.items[1]
  expect(legacy?.type === 'message' && legacy.message.isRunning).toBe(false)
})

const delegateAction = (task: string, result: string | null) => ({
  type: 'tool' as const,
  name: 'delegate',
  arguments: JSON.stringify({ task, effort: 'small' }),
  result,
})
const delegatedEdit = (id: string, task = 'List the files') => ({
  ...edit,
  delegation: { id, model: 'mistral/mistral-small-latest', modelName: 'Mistral Small', task },
})
const delegationsOf = (conversation: ReturnType<typeof conversationWith>) =>
  conversation?.items.flatMap(messagesOf).flatMap(({ id, step, delegation }) =>
    delegation
      ? [
          {
            id: String(id),
            actionResult: step?.type === 'tool' ? step.result : undefined,
            steps: delegation.steps.map((delegated) => String(delegated.id)),
            durationMilliseconds: delegation.durationMilliseconds,
            status: delegation.status,
            result: delegation.result,
          },
        ]
      : [],
  )

test('the steps of a delegation are grouped into the delegate action whose task they carry', () => {
  const conversation = conversationWith([
    replyRow(2, 'step', { step: delegateAction('List the files', 'Two files.'), at: 2 }),
    replyRow(3, 'step', { step: delegatedEdit('delegation-1'), at: 5 }),
    replyRow(4, 'step', { step: delegatedEdit('delegation-1'), at: 9 }),
    replyRow(5, 'agent', { body: 'Listed.', at: 12 }),
  ])
  expect(itemSummaryOf(conversation)).toEqual(['member', 'step tool', 'agent'])
  expect(delegationsOf(conversation)).toMatchObject([
    { id: 'message-2', actionResult: 'Two files.', steps: ['message-3', 'message-4'], durationMilliseconds: 7000 },
  ])
})

test('a delegate action stored after its delegation steps still gathers them, where the action sits', () => {
  const conversation = conversationWith([
    replyRow(2, 'step', { step: delegatedEdit('delegation-1'), at: 5 }),
    replyRow(3, 'step', { step: delegatedEdit('delegation-1'), at: 9 }),
    replyRow(4, 'step', { step: delegateAction('List the files', 'Two files.'), at: 10 }),
    replyRow(5, 'agent', { body: 'Listed.', at: 12 }),
  ])
  expect(itemSummaryOf(conversation)).toEqual(['member', 'step tool', 'agent'])
  expect(delegationsOf(conversation)).toMatchObject([
    { id: 'message-4', actionResult: 'Two files.', steps: ['message-2', 'message-3'], durationMilliseconds: 5000 },
  ])
})

test('a delegation without a matching delegate action is still one group, at its first step', () => {
  const rows = [
    replyRow(2, 'step', { step: delegateAction('Another task', null), at: 2 }),
    replyRow(3, 'step', { step: delegatedEdit('delegation-1'), at: 5 }),
    replyRow(4, 'step', { step: delegatedEdit('delegation-1'), at: 9 }),
  ]
  const running = conversationWith(rows, true)
  expect(itemSummaryOf(running)).toEqual(['member', 'step tool', 'step tool'])
  expect(delegationsOf(running)).toMatchObject([
    { id: 'message-3', actionResult: null, steps: ['message-3', 'message-4'], durationMilliseconds: null },
  ])
  expect(delegationsOf(conversationWith(rows))).toMatchObject([
    { id: 'message-3', actionResult: '', steps: ['message-3', 'message-4'], durationMilliseconds: 4000 },
  ])
})

test('two delegations of the same task in one turn match the delegate actions in order', () => {
  const conversation = conversationWith([
    replyRow(2, 'step', { step: delegateAction('List the files', 'First.'), at: 2 }),
    replyRow(3, 'step', { step: delegatedEdit('delegation-1'), at: 3 }),
    replyRow(4, 'step', { step: delegatedEdit('delegation-1'), at: 4 }),
    replyRow(5, 'step', { step: delegateAction('List the files', 'Second.'), at: 5 }),
    replyRow(6, 'step', { step: delegatedEdit('delegation-2'), at: 6 }),
    replyRow(7, 'agent', { body: 'Listed twice.', at: 8 }),
  ])
  expect(itemSummaryOf(conversation)).toEqual(['member', 'fold Worked for 6s · 2 steps: tool, tool', 'agent'])
  expect(delegationsOf(conversation)).toMatchObject([
    { id: 'message-2', actionResult: 'First.', steps: ['message-3', 'message-4'], durationMilliseconds: 2000 },
    { id: 'message-5', actionResult: 'Second.', steps: ['message-6'], durationMilliseconds: 1000 },
  ])
})

test('durations read in seconds, tenths under ten seconds, and minutes', () => {
  expect(durationLabelOf(400)).toBe('0.4s')
  expect(durationLabelOf(4000)).toBe('4s')
  expect(durationLabelOf(12_400)).toBe('12s')
  expect(durationLabelOf(72_000)).toBe('1m 12s')
})

test('a Claude Code subagent gathers the steps that carry its tool call id into its Task step', () => {
  const subagentEdit = { ...edit, delegation: { id: 'message-2', model: '', modelName: '', task: '' } }
  const conversation = conversationWith([
    replyRow(2, 'step', { step: { type: 'tool', name: 'Task', arguments: '{}', result: 'Listed.' }, at: 2 }),
    replyRow(3, 'step', { step: subagentEdit, at: 5 }),
    replyRow(4, 'step', { step: subagentEdit, at: 6 }),
    replyRow(5, 'agent', { body: 'Done.', at: 8 }),
  ])
  expect(itemSummaryOf(conversation)).toEqual(['member', 'step tool', 'agent'])
  expect(delegationsOf(conversation)).toMatchObject([
    { id: 'message-2', actionResult: 'Listed.', steps: ['message-3', 'message-4'], durationMilliseconds: 4000 },
  ])
})

const awaitAction = (id: string, result: string | null) => ({
  type: 'tool' as const,
  name: 'await_task',
  arguments: JSON.stringify({ taskId: id }),
  result,
})

test('an awaited delegation stays one group with await_task’s answer, and the next delegation of that task gets its own', () => {
  const conversation = conversationWith([
    replyRow(2, 'step', { step: delegateAction('List the files', stillRunningOf('delegation-1')) }),
    replyRow(3, 'step', { step: delegatedEdit('delegation-1') }),
    replyRow(4, 'step', { step: awaitAction('delegation-1', 'First.') }),
    replyRow(5, 'step', { step: delegateAction('List the files', 'Second.') }),
    replyRow(6, 'step', { step: delegatedEdit('delegation-2') }),
  ])
  expect(delegationsOf(conversation)).toMatchObject([
    { id: 'message-2', status: 'finished', result: 'First.', steps: ['message-3'] },
    { id: 'message-5', status: 'finished', result: 'Second.', steps: ['message-6'] },
  ])
})

const checkAction = (id: string, result: string | null, cancel?: true) => ({
  type: 'tool' as const,
  name: 'check_task',
  arguments: JSON.stringify({ taskId: id, ...(cancel && { cancel }) }),
  result,
})

test('check_task folds into its delegation: a progress report leaves it running, a cancel reads stopped, and a finished answer is its result', () => {
  const delegated = [
    replyRow(2, 'step', { step: delegateAction('List the files', stillRunningOf('delegation-1')) }),
    replyRow(3, 'step', { step: delegatedEdit('delegation-1') }),
  ]
  const checked = (step: ReturnType<typeof checkAction>, isRunning = false) =>
    conversationWith([...delegated, replyRow(4, 'step', { step })], isRunning)
  const progress = checked(checkAction('delegation-1', taskProgressOf('delegation-1', [])), true)
  expect(itemSummaryOf(progress)).toEqual(['member', 'step tool'])
  expect(delegationsOf(progress)).toMatchObject([
    { id: 'message-2', status: 'running', result: null, steps: ['message-3'] },
  ])
  const cancelled = checked(checkAction('delegation-1', cancelledTaskOf('delegation-1', []), true), true)
  expect(delegationsOf(cancelled)).toMatchObject([
    { id: 'message-2', status: 'stopped', result: null, steps: ['message-3'] },
  ])
  expect(delegationsOf(checked(checkAction('delegation-1', 'Two files.')))).toMatchObject([
    { id: 'message-2', status: 'finished', result: 'Two files.', steps: ['message-3'] },
  ])
})
test('a delegation still running reads running, without its still-running answer as a result; an error reads failed, stopped once the turn is', () => {
  const stillRunning = conversationWith(
    [
      replyRow(2, 'step', { step: delegateAction('List the files', stillRunningOf('delegation-1')) }),
      replyRow(3, 'step', { step: delegatedEdit('delegation-1') }),
    ],
    true,
  )
  expect(delegationsOf(stillRunning)).toMatchObject([
    { id: 'message-2', status: 'running', result: null, steps: ['message-3'] },
  ])
  const interrupted = (isStopped: boolean) =>
    delegationsOf(
      conversationWith([
        replyRow(2, 'step', { step: { ...delegateAction('List the files', 'Interrupted.'), isError: true } }),
        replyRow(3, 'step', { step: delegatedEdit('delegation-1') }),
        ...(isStopped ? [replyRow(4, 'notice', { body: 'Stopped by Alice' })] : []),
      ]),
    )?.map(({ status }) => status)
  expect(interrupted(true)).toEqual(['stopped'])
  expect(interrupted(false)).toEqual(['failed'])
})

test.each([
  ['the owner', alice, { canPost: true, canConfigure: true }, true],
  ['a prompter', bob, { canPost: true, canConfigure: false }, true],
  ['a reader', lee, { canPost: false, canConfigure: false }, false],
])(
  '%s of Invoice bug posts and configures by their role, and edits only their own messages when they post',
  (_, viewer, access, canEditOwn) => {
    const invoiceBug = chatId('chat-invoice-bug')
    const snapshot = createMockSnapshot()
    const othersMessage = { ...replyRow(2, 'agent'), chatId: invoiceBug, id: messageId('others'), authorId: null }
    const ownMessage = {
      ...othersMessage,
      kind: 'member' as const,
      id: messageId('own'),
      authorId: viewer,
      replyToId: null,
    }
    const conversation = viewOf(
      { ...snapshot, messages: [...snapshot.messages, othersMessage, ownMessage] },
      { viewer, chat: invoiceBug },
    )
    const canEditOf = (id: string) => conversation?.messages.find((message) => message.id === id)?.canEdit
    expect(conversation).toMatchObject(access)
    expect(canEditOf('own')).toBe(canEditOwn)
    expect(canEditOf('others')).toBe(false)
  },
)

test('a chat on a Spyria runtime needs the viewer’s LLM key in its workspace; a channel or a session on their machine does not', () => {
  const snapshot = createMockSnapshot()
  const withoutKey = { ...snapshot, llmCredentials: [] }
  const onMachine = withResearch(withoutKey, { localSession: true })
  const needsLlmKeyIn = (chat: string, from: Snapshot) => viewOf(from, { chat: chatId(chat) })?.needsLlmKey
  expect(needsLlmKeyIn('chat-research', snapshot)).toBe(false)
  expect(needsLlmKeyIn('chat-research', withoutKey)).toBe(true)
  expect(needsLlmKeyIn('chat-research', onMachine)).toBe(false)
  expect(needsLlmKeyIn('chat-welcome', withoutKey)).toBe(false)
})

test('a public AI chat offers to join to a member who is not in it, a private one does not', () => {
  const publicResearch = withResearch(createMockSnapshot(), { visibility: 'public' })
  const privateResearch = withResearch(createMockSnapshot(), { visibility: 'private' })
  expect(viewOf(publicResearch, { viewer: lee })).toMatchObject({ type: 'runtime', canJoin: true })
  expect(viewOf(publicResearch)?.canJoin).toBe(false)
  expect(viewOf(privateResearch, { viewer: lee })?.canJoin).toBe(false)
})

test('messages carry their edited flag and the agent as their author', () => {
  const edited = { ...replyRow(2, 'agent'), editedAt: '2026-10-01T09:01:00.000Z' }
  const snapshot = snapshotWith({ turn: false, waiting: false })
  const message = viewOf({ ...snapshot, messages: [...snapshot.messages, edited] })?.messages.find(
    ({ id }) => id === edited.id,
  )
  expect(message).toMatchObject({ isEdited: true, authorName: 'Agent' })
  expect(conversationWith([replyRow(2, 'agent')])?.messages.at(-1)?.isEdited).toBe(false)
})

test('a message carries the picture of its member author, an agent message none, and a prompt of the quality gates is theirs, not the owner’s', () => {
  const picture = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
  const snapshot = snapshotWith({ turn: false, waiting: false })
  const ownerPrompt = snapshot.messages.find((message) => message.id === prompt)
  if (!ownerPrompt) throw new Error('No prompt')
  const loopPrompt = {
    ...ownerPrompt,
    id: messageId('message-loop-prompt'),
    seq: 3,
    step: { type: 'dev_loop_prompt', loopId: 'message-loop', phase: 'command' },
  }
  const quotingLoopPrompt = { ...ownerPrompt, id: messageId('message-quote'), seq: 4, quotedMessageId: loopPrompt.id }
  const conversation = viewOf({
    ...snapshot,
    memberships: snapshot.memberships.map((membership) =>
      membership.memberId === alice ? { ...membership, avatar: picture } : membership,
    ),
    messages: [...snapshot.messages, replyRow(2, 'agent'), loopPrompt, quotingLoopPrompt],
  })
  const messageWith = (id: string) => conversation?.messages.find((message) => message.id === id)
  expect(messageWith(prompt)).toMatchObject({ authorName: 'Alice', authorAvatar: picture, canEdit: false })
  expect(messageWith(quotingLoopPrompt.id)).toMatchObject({ authorName: 'Alice', canEdit: true })
  expect(messageWith(replyRow(2, 'agent').id)).toMatchObject({ authorName: 'Agent', authorAvatar: null })
  expect(messageWith(loopPrompt.id)).toMatchObject({ authorName: 'Quality gates', authorAvatar: null, canEdit: false })
  expect(messageWith(quotingLoopPrompt.id)?.quote?.original?.authorName).toBe('Quality gates')
})

type RunsOnSetup = {
  viewer?: typeof alice
  isOwner?: boolean
  spyriaRuntimeAvailable?: boolean
  isTurnActive?: boolean
  machineSession?: 'online' | 'offline'
  workspaceHost?: HostState
  machine?: HostState
  signedIn?: string[]
  isSwitchOff?: boolean
  reply?: 'agent' | 'step'
}
type HostState = 'online' | 'offline' | 'needs update'
const runsOnChoicesOf = ({
  viewer = alice,
  isOwner = true,
  spyriaRuntimeAvailable,
  isTurnActive = false,
  machineSession,
  workspaceHost,
  machine,
  signedIn = [],
  isSwitchOff = false,
  reply,
}: RunsOnSetup) => {
  const snapshot = snapshotWith({ turn: isTurnActive, waiting: false })
  const hostRow = (id: string, state: HostState, ownerId: typeof alice | null) => ({
    workspaceId: acme,
    id: runtimeHostId(id),
    name: id,
    status: state === 'offline' ? ('offline' as const) : ('online' as const),
    claimExpiresAt: null,
    capacity: {
      cpus: 4,
      memoryBytes: 8,
      dockerVersion: '29',
      rootless: true,
      cgroupDriver: 'systemd',
      limitsEnforced: true,
      cap: 2,
      signedIn,
    },
    runningRuntimes: 0,
    hostVersion: null,
    protocolVersion: state === 'needs update' ? minimumHostProtocol - 1 : minimumHostProtocol,
    ownerId,
  })
  return getConversation(
    acme,
    research,
    viewer,
    spyriaRuntimeAvailable,
  )({
    ...withResearch(snapshot, { ownerId: isOwner ? viewer : bob }),
    workspaces: snapshot.workspaces.map((workspace) => ({
      ...workspace,
      localSessions: workspace.id !== acme || !isSwitchOff,
    })),
    messages: [...snapshot.messages, ...(reply ? [replyRow(2, reply)] : [])],
    runtimeHosts: [
      ...(workspaceHost ? [hostRow('host-workspace', workspaceHost, null)] : []),
      ...(machine ? [hostRow('host-machine', machine, viewer)] : []),
    ],
    runtimes: machineSession
      ? [
          {
            workspaceId: acme,
            id: runtimeId('runtime-machine'),
            chatId: research,
            hostId: runtimeHostId('host-machine'),
            state: 'running',
            failure: null,
            hostOnline: machineSession === 'online',
          },
        ]
      : [],
  })?.runsOnChoices
}

test.each<[string, RunsOnSetup, readonly RunsOn[] | null]>([
  ['admin owner, nothing connected', {}, ['runtime']],
  [
    'admin owner, workspace host and both tools',
    { workspaceHost: 'online', machine: 'online', signedIn: ['claude-code', 'codex'] },
    ['runtime', 'claude-code', 'codex'],
  ],
  [
    'admin owner, offline workspace host, Claude signed in',
    { workspaceHost: 'offline', machine: 'online', signedIn: ['claude-code'] },
    ['claude-code'],
  ],
  [
    'admin owner, workspace host, Codex signed in',
    { workspaceHost: 'online', machine: 'online', signedIn: ['codex'] },
    ['runtime', 'codex'],
  ],
  ['admin owner, machine online with no tool signed in', { machine: 'online' }, ['runtime']],
  [
    'admin owner, machine offline with both tools',
    { machine: 'offline', signedIn: ['claude-code', 'codex'] },
    ['runtime'],
  ],
  ['not the owner', { isOwner: false }, null],
  [
    'member owner, availability unknown, Claude signed in',
    { viewer: bob, machine: 'online', signedIn: ['claude-code'] },
    null,
  ],
  ['member owner, availability unknown, nothing connected', { viewer: bob }, ['runtime']],
  [
    'member owner, Spyria runtime available, Claude signed in',
    { viewer: bob, spyriaRuntimeAvailable: true, machine: 'online', signedIn: ['claude-code'] },
    ['runtime', 'claude-code'],
  ],
  [
    'member owner, Spyria runtime unavailable, Claude signed in',
    { viewer: bob, spyriaRuntimeAvailable: false, machine: 'online', signedIn: ['claude-code'] },
    ['claude-code'],
  ],
  [
    'member owner ignores an online workspace host',
    { viewer: bob, spyriaRuntimeAvailable: false, workspaceHost: 'online', machine: 'online', signedIn: ['codex'] },
    ['codex'],
  ],
  ['an active turn', { isTurnActive: true, workspaceHost: 'online' }, null],
  [
    'a machine session on an online host',
    { machineSession: 'online', machine: 'online', signedIn: ['claude-code'] },
    null,
  ],
  [
    'a machine session whose host is offline',
    { machineSession: 'offline', machine: 'online', signedIn: ['claude-code'] },
    ['claude-code'],
  ],
  [
    'the workspace switch off',
    { isSwitchOff: true, workspaceHost: 'online', machine: 'online', signedIn: ['claude-code', 'codex'] },
    ['runtime'],
  ],
  ['an agent message', { reply: 'agent' }, null],
  [
    'admin owner, workspace host connected only to receive its update, Claude signed in',
    { workspaceHost: 'needs update', machine: 'online', signedIn: ['claude-code'] },
    ['claude-code'],
  ],
  [
    'admin owner, workspace host and machine connected only to receive their update',
    { workspaceHost: 'needs update', machine: 'needs update', signedIn: ['claude-code'] },
    ['runtime'],
  ],
])('Runs on choices: %s', (_, setup, expected) => {
  expect(runsOnChoicesOf(setup)).toEqual(expected)
})

test('a chat started from a chat the viewer cannot read shows no origin link', () => {
  const startedFrom = (sourceId: string) =>
    viewOf(withResearch(createMockSnapshot(), { originChatId: chatId(sourceId) }))?.origin
  expect(startedFrom('chat-welcome')).toEqual({ chatId: chatId('chat-welcome'), name: 'Welcome', type: 'channel' })
  expect(startedFrom('chat-not-synced')).toBeNull()
})

const welcome = chatId('chat-welcome')
const welcomeRoot = messageId('message-welcome-2')
const threadReply = (seq: number, authorId: typeof alice, fields: Partial<Snapshot['messages'][number]> = {}) => ({
  ...replyRow(seq, 'agent'),
  chatId: welcome,
  id: messageId(`reply-${seq}`),
  kind: 'member' as const,
  authorId,
  replyToId: null,
  threadRootId: welcomeRoot,
  ...fields,
})
const welcomeFor = (
  viewer: typeof alice,
  rows: readonly Snapshot['messages'][number][],
  fields: Partial<Snapshot> = {},
) => {
  const snapshot = createMockSnapshot()
  return viewOf({ ...snapshot, messages: [...snapshot.messages, ...rows], ...fields }, { viewer, chat: welcome })
}

test('thread replies stay out of the channel flow and gather in order under their root, with the viewer’s new ones counted', () => {
  const conversation = welcomeFor(
    alice,
    [
      threadReply(3, bob),
      threadReply(4, alice),
      threadReply(5, bob),
      threadReply(6, bob, { deletedAt: '2026-10-01T09:10:00.000Z' }),
    ],
    {
      threadReadMarkers: [
        { workspaceId: acme, memberId: alice, chatId: welcome, threadRootId: welcomeRoot, lastReadSeq: 3 },
      ],
    },
  )
  expect(conversation?.messages.map((message) => String(message.id))).toEqual([
    'message-welcome-1',
    'message-welcome-2',
  ])
  expect(conversation?.items.map((item) => item.type === 'message' && String(item.message.id))).toEqual([
    'message-welcome-1',
    'message-welcome-2',
  ])
  expect(conversation?.messages[0]?.thread).toEqual({ replies: [], newCount: 0 })
  const thread = conversation?.messages[1]?.thread
  expect(thread?.replies.map((reply) => String(reply.id))).toEqual(['reply-3', 'reply-4', 'reply-5', 'reply-6'])
  expect(thread?.newCount).toBe(1)
  expect(thread?.replies[0]).toMatchObject({ authorName: 'Bob', canReply: false, thread: null })
  expect(welcomeFor(alice, [threadReply(3, bob), threadReply(4, bob)])?.messages[1]?.thread?.newCount).toBe(2)
})

test.each([
  ['a top-level channel message for a poster', alice, [], 'message-welcome-2', { canReply: true, hasThread: true }],
  [
    'a deleted root, which keeps its thread',
    alice,
    [{ deletedAt: '2026-10-01T09:10:00.000Z' }],
    'message-welcome-2',
    { canReply: false, hasThread: true },
  ],
  ['a top-level channel message for a reader', lee, [], 'message-welcome-2', { canReply: false, hasThread: true }],
] as const)('reply in thread on %s', (_, viewer, [rootFields], id, { canReply, hasThread }) => {
  const snapshot = createMockSnapshot()
  const conversation = viewOf(
    {
      ...snapshot,
      messages: snapshot.messages.map((message) =>
        message.id === welcomeRoot ? { ...message, ...rootFields } : message,
      ),
      chatMembers: [
        ...snapshot.chatMembers,
        { workspaceId: acme, chatId: welcome, memberId: lee, roleId: 'reader', sidebarPosition: null, projectId: null },
      ],
    },
    { viewer, chat: welcome },
  )
  const message = conversation?.messages.find((candidate) => candidate.id === id)
  expect({ canReply: message?.canReply, hasThread: message?.thread !== null }).toEqual({ canReply, hasThread })
})

test('a reply whose root or prompt is no longer kept shows in the flow, saying its original is gone, and a reply whose root is only not loaded stays out of it', () => {
  const orphan = {
    ...threadReply(3, bob, { id: messageId('reply-orphan'), threadRootId: messageId('message-expired') }),
    originalHidden: true,
  }
  const unloadedRootReply = threadReply(5, bob, {
    id: messageId('reply-of-unloaded-root'),
    threadRootId: messageId('message-not-loaded'),
  })
  const conversation = welcomeFor(alice, [orphan, threadReply(4, bob), unloadedRootReply])
  expect(
    conversation?.messages.map(({ id, isOriginalHidden, thread }) => ({
      id: String(id),
      isOriginalHidden,
      replies: thread?.replies.map((reply) => String(reply.id)) ?? null,
    })),
  ).toEqual([
    { id: 'message-welcome-1', isOriginalHidden: false, replies: [] },
    { id: 'message-welcome-2', isOriginalHidden: false, replies: ['reply-4'] },
    { id: 'reply-orphan', isOriginalHidden: true, replies: null },
  ])
  expect(conversation?.messages[2]?.canReply).toBe(false)
  const agentReplies = viewOf({
    ...createMockSnapshot(),
    messages: [
      { ...replyRow(2, 'agent', { replyToId: 'message-expired' }), originalHidden: true },
      { ...replyRow(3, 'agent', { replyToId: null }), kind: 'member' as const, authorId: alice },
      replyRow(4, 'agent', { replyToId: 'message-not-loaded' }),
    ],
  })?.messages.map(({ id, isOriginalHidden }) => [String(id), isOriginalHidden])
  expect(agentReplies).toEqual([
    ['message-2', true],
    ['message-3', false],
    ['message-4', false],
  ])
})

test('a runtime chat has no threads', () => {
  expect(
    conversationWith([replyRow(2, 'agent')])?.messages.map(({ canReply, thread }) => ({ canReply, thread })),
  ).toEqual([
    { canReply: false, thread: null },
    { canReply: false, thread: null },
  ])
})

test('a message started into runtimes links each one the viewer can read and names the starter of the others', () => {
  const runtimeOrigins = [
    { workspaceId: acme, chatId: welcome, runtimeChatId: research, messageId: welcomeRoot, startedBy: alice },
    {
      workspaceId: acme,
      chatId: welcome,
      runtimeChatId: chatId('chat-invoice-bug'),
      messageId: welcomeRoot,
      startedBy: bob,
    },
  ]
  const runtimesSeenBy = (viewer: typeof alice) =>
    welcomeFor(viewer, [], { runtimeOrigins })?.messages.find((message) => message.id === welcomeRoot)?.runtimes
  expect(runtimesSeenBy(alice)).toEqual([
    { chatId: research, startedByName: 'Alice', name: 'Research' },
    { chatId: chatId('chat-invoice-bug'), startedByName: 'Bob', name: 'Invoice bug' },
  ])
  expect(runtimesSeenBy(lee)).toEqual([
    { chatId: research, startedByName: 'Alice', name: null },
    { chatId: chatId('chat-invoice-bug'), startedByName: 'Bob', name: 'Invoice bug' },
  ])
  expect(
    welcomeFor(alice, [], { runtimeOrigins })?.messages.filter((message) => message.runtimes.length > 0),
  ).toHaveLength(1)
})

test('the pull request chip shows the newest card of the chat, also one older than the synced messages', () => {
  const card = (seq: number, number: number) => ({
    ...replyRow(seq, 'step', {
      replyToId: null,
      step: { type: 'pull_request', number, state: 'open', url: `pr/${number}` },
    }),
    authorId: alice,
  })
  const snapshot = snapshotWith({ turn: false, waiting: false })
  const pullRequestWith = (pinnedSteps: Snapshot['pinnedSteps'], messages: Snapshot['messages']) =>
    viewOf({ ...snapshot, pinnedSteps, messages: [...snapshot.messages, ...messages] })?.pullRequest
  expect(pullRequestWith([card(2, 7)], [])).toEqual({ number: 7, state: 'open', url: 'pr/7' })
  expect(pullRequestWith([card(2, 7)], [card(9, 8)])).toEqual({ number: 8, state: 'open', url: 'pr/8' })
  expect(pullRequestWith([], [])).toBeNull()
})

test('an archived chat shows no conversation', () => {
  const snapshot = snapshotWith({ turn: false, waiting: false })
  expect(viewOf(snapshot)).not.toBeNull()
  expect(viewOf(withResearch(snapshot, { archived: true }))).toBeNull()
})

test('a reply shows the message it quotes with its author, a deleted one as deleted, and one not loaded by its id only', () => {
  const quoting = (seq: number, quotedMessageId: string) => ({
    ...threadReply(seq, alice),
    threadRootId: null,
    quotedMessageId: messageId(quotedMessageId),
  })
  const conversation = welcomeFor(alice, [
    { ...threadReply(4, bob), threadRootId: null, deletedAt: '2026-10-01T09:10:00.000Z' },
    quoting(5, 'message-welcome-1'),
    quoting(6, 'reply-4'),
    quoting(7, 'message-not-loaded'),
  ])
  expect(conversation?.messages.slice(-3).map((message) => message.quote)).toEqual([
    {
      id: messageId('message-welcome-1'),
      original: { authorName: 'Bob', body: 'Welcome to the team!', isDeleted: false },
    },
    { id: messageId('reply-4'), original: { authorName: 'Bob', body: '', isDeleted: true } },
    { id: messageId('message-not-loaded'), original: null },
  ])
  expect(conversation?.messages.map(({ canQuote }) => canQuote)).toEqual([true, true, false, true, true, true])
  const invoiceBugFor = (viewer: typeof alice) =>
    viewOf(createMockSnapshot(), { viewer, chat: chatId('chat-invoice-bug') })?.messages.map(({ kind, canQuote }) => ({
      kind,
      canQuote,
    }))
  expect(invoiceBugFor(alice)).toEqual([
    { kind: 'member', canQuote: true },
    { kind: 'agent', canQuote: true },
    { kind: 'step', canQuote: false },
    { kind: 'agent', canQuote: true },
  ])
  expect(invoiceBugFor(lee)?.map(({ canQuote }) => canQuote)).toEqual([false, false, false, false])
})

const lintRules = {
  ...defaultDevLoopRules,
  steps: [{ kind: 'command' as const, name: 'Lint', command: 'bun run lint', timeoutMinutes: 10, fixes: 2 }],
}
const fixPrompt = messageId('message-fix')
const memberRow = (seq: number, body: string, id = messageId(`message-${seq}`)) => ({
  ...replyRow(seq, 'agent', { body, replyToId: null }),
  id,
  kind: 'member' as const,
  authorId: alice,
})
const loopConversationWith = (step: DevLoopStep, rows: Snapshot['messages'] = []) =>
  conversationWith([
    replyRow(2, 'step', { step: edit }),
    replyRow(3, 'step', { step, replyToId: null }),
    replyRow(4, 'agent', { body: 'Done.' }),
    memberRow(5, 'Lint failed', fixPrompt),
    replyRow(6, 'agent', { body: 'Fixed.', replyToId: fixPrompt }),
    ...rows,
  ])
const firstRound = restarted(newDevLoop(prompt, turnStart, 'acme/app', lintRules, { title: 'Fix totals', body: '' }))
const secondRound = restarted({ ...firstRound, lastPromptId: fixPrompt })

test('a running loop’s card leaves the chat flow to be pinned above the message box', () => {
  const conversation = loopConversationWith(secondRound)
  expect(conversation?.activeDevLoop).toEqual(secondRound)
  expect(itemSummaryOf(conversation)).toEqual(['member', 'step file', 'agent', 'member', 'agent'])
})

test('the pinned card is the newest loop of the chat, also one older than the synced messages, and none once it ended', () => {
  const loopCard = (seq: number, step: DevLoopStep) => replyRow(seq, 'step', { step, replyToId: null })
  const snapshot = snapshotWith({ turn: false, waiting: false })
  const activeLoopWith = (pinnedSteps: Snapshot['pinnedSteps'], messages: Snapshot['messages']) =>
    viewOf({ ...snapshot, pinnedSteps, messages: [...snapshot.messages, ...messages] })?.activeDevLoop
  expect(activeLoopWith([loopCard(2, firstRound)], [])).toEqual(firstRound)
  expect(activeLoopWith([loopCard(2, stopped(firstRound, 'Stopped'))], [loopCard(9, secondRound)])).toEqual(secondRound)
  expect(activeLoopWith([loopCard(2, firstRound)], [loopCard(9, stopped(secondRound, 'Stopped'))])).toBeNull()
  expect(activeLoopWith([], [])).toBeNull()
})

test('an ended loop’s card stays where its first round started', () => {
  const conversation = loopConversationWith(stopped(firstRound, 'Lint failed: over to you'))
  expect(conversation?.activeDevLoop).toBeNull()
  expect(itemSummaryOf(conversation)).toEqual(['member', 'step file', 'step dev_loop', 'agent', 'member', 'agent'])
})

test('an ended loop’s card stays after its last round, with a marker where it was, above the outcome and what came after', () => {
  const conversation = loopConversationWith(stopped(secondRound, 'Lint failed: over to you'), [
    replyRow(7, 'notice', { body: 'Lint failed: over to you', replyToId: fixPrompt }),
    memberRow(8, 'Thanks'),
  ])
  expect(itemSummaryOf(conversation)).toEqual([
    'member',
    'step file',
    'notice',
    'agent',
    'member',
    'agent',
    'step dev_loop',
    'notice',
    'member',
  ])
  expect(conversation?.items[2]).toMatchObject({ message: { body: 'Quality gates: round 2, see below' } })
})

test('a message an agent posted in a channel for its prompter reads as Agent from them, and nobody edits it', () => {
  const standup = chatId('chat-standup')
  const posted = {
    ...replyRow(90, 'agent', { body: 'The build is green', replyToId: null }),
    chatId: standup,
    authorId: bob,
  }
  const snapshot = createMockSnapshot()
  const conversation = viewOf({ ...snapshot, messages: [...snapshot.messages, posted] }, { viewer: bob, chat: standup })
  const shown = conversation?.messages.find(({ id }) => id === posted.id)
  expect(shown).toMatchObject({ kind: 'agent', authorName: 'Agent from Bob', canEdit: false })
  expect(shown?.canReply).toBe(true)
})

test("a direct message is titled with the other member's name, even once they left it, and member messages name their author for the profile", () => {
  const snapshot = snapshotWith({ turn: false, waiting: false })
  const directChatId = directChatIdOfPair(alice, bob)
  const toDirectChat = <Row extends { chatId: string }>(row: Row) =>
    row.chatId === research ? { ...row, chatId: directChatId } : row
  const researchAsDirectChat = withResearch(snapshot, { type: 'channel', visibility: 'direct' })
  const direct = {
    ...researchAsDirectChat,
    chats: researchAsDirectChat.chats.map((chat) => (chat.id === research ? { ...chat, id: directChatId } : chat)),
    messages: [...snapshot.messages, replyRow(2, 'agent')].map(toDirectChat),
    chatMembers: [
      ...snapshot.chatMembers,
      {
        workspaceId: acme,
        chatId: research,
        memberId: bob,
        roleId: 'prompter',
        sidebarPosition: null,
        projectId: null,
      },
    ].map(toDirectChat),
  }
  const afterBobLeft = { ...direct, chatMembers: direct.chatMembers.filter(({ memberId }) => memberId !== bob) }
  expect(viewOf(direct, { chat: directChatId })).toMatchObject({ title: 'Bob', isDirect: true })
  expect(viewOf(direct, { chat: directChatId, viewer: bob })).toMatchObject({ title: 'Alice', isDirect: true })
  expect(viewOf(afterBobLeft, { chat: directChatId })).toMatchObject({ title: 'Bob', isDirect: true })
  expect(viewOf(snapshot)).toMatchObject({ title: 'Research', isDirect: false })
  expect(
    viewOf(direct, { chat: directChatId })?.messages.map(({ kind, authorMemberId }) => [kind, authorMemberId]),
  ).toEqual([
    ['member', alice],
    ['agent', null],
  ])
})
