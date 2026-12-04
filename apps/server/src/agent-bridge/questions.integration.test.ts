import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { rebuildMessages } from '@spyria/conversation/server'
import { schema } from '@spyria/db/zero'
import type { ChatId } from '@spyria/kernel'
import {
  acme,
  addLlmKey,
  alice,
  aliceInAcme,
  bob,
  chatAccessRows,
  chatAs,
  sessionTokenOf,
  startAgentStack,
  succeeded,
  waitFor,
} from '../testing/testing.ts'

setDefaultTimeout(40_000)
const { database, app, agentHost, mutate, newRuntimeChat, prompt, turnOf, messagesOf, finished, ...stack } =
  await startAgentStack({ routing: true })
afterEach(async () => {
  await database.$client`update runtime_hosts set removed_at = now() where owner_id = ${alice} and removed_at is null`
})

type QuestionFrame = { chatId: string; promptId?: string; isSnapshot?: boolean; question: Record<string, unknown> }
const machine = async (signedIn = ['claude-code']) => (await agentHost('Machine', { ownerId: alice, signedIn })).relay
const workspaceHost = () => agentHost('Workspace host')
const repliesTo = (messageId: string) => stack.repliesTo(messageId, ['kind', 'body', 'step'])
const questionsIn = (frames: string[]) =>
  frames.map((frame) => JSON.parse(frame) as QuestionFrame).filter((frame) => frame.question !== undefined)
const askedIn = async (frames: string[], count = 1) => {
  await waitFor(() => questionsIn(frames).length >= count)
  return String(questionsIn(frames)[count - 1]?.question.questionId)
}
const post = async (path: string, body: object, member: string = alice) =>
  (
    await app.request(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await sessionTokenOf(database, acme, member)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
  ).status
const answer = (chat: ChatId, questionId: string, body: object, member?: string) =>
  post(`/api/chats/${chat}/questions/${questionId}`, body, member)
const questionItemsOf = async (chat: ChatId) =>
  (await messagesOf(chat)).filter((message) => (message.step as { type?: string } | null)?.type === 'question')
const ended = async (promptId: string, chat: ChatId) => {
  await waitFor(async () => (await turnOf(chat)) === null)
  return repliesTo(promptId)
}

const claudeQuestion = {
  sessionUpdate: 'question',
  questionId: expect.any(String),
  toolCallId: 'ask-1',
  kind: 'question',
  questions: [
    {
      id: 'question_0',
      header: 'Database',
      text: 'Which database should we use?',
      options: [
        { value: 'Postgres', label: 'Postgres', description: 'Relational' },
        { value: 'SQLite', label: 'SQLite', description: 'Embedded' },
      ],
      multi: false,
      free: true,
    },
  ],
}

test('a machine question reaches viewers live and again after a reconnect; the owner’s answer continues the turn and is stored once', async () => {
  const relay = await machine()
  const chat = await newRuntimeChat({ harness: 'claude-code' })
  const frames = await stack.subscribedFrames(chat)
  const asked = await prompt(chat, 'stub:ask')
  const questionId = await askedIn(frames)
  expect(questionsIn(frames)[0]).toEqual({ chatId: chat, promptId: asked, question: claudeQuestion })

  relay.dropSockets()
  await waitFor(() => relay.socketPaths.length === 2)
  await askedIn(frames, 2)
  const reconnected = await stack.subscribedFrames(chat)
  expect(questionsIn(reconnected)).toEqual([
    { chatId: chat, promptId: asked, question: { ...claudeQuestion, questionId }, isSnapshot: true },
  ])

  expect(await answer(chat, questionId, { answers: { question_0: 'SQLite' } }, bob)).toBe(403)
  expect(await answer(chat, questionId, { answers: 'SQLite' })).toBe(400)
  for (const refusedId of ['not.an.id', 'a%20b', 'q'.repeat(65)])
    expect(await answer(chat, refusedId, { answers: { question_0: 'SQLite' } })).toBe(400)
  expect(await answer(chat, questionId, { answers: { question_0: 'SQLite' }, answeredBy: bob })).toBe(200)
  const replies = await finished(asked, chat)
  expect(replies.map(({ body }) => body)).toEqual([
    '[t1]',
    'question',
    'answer:{"action":"accept","content":{"question_0":"SQLite"}} Hello from the stub (model stub-default, mode bypassPermissions).',
  ])
  const { sessionUpdate: _, ...stored } = { ...claudeQuestion, questionId }
  expect(replies[1]).toMatchObject({
    kind: 'step',
    step: { type: 'question', ...stored, answers: { question_0: 'SQLite' }, answeredBy: alice },
  })
  expect(await answer(chat, questionId, { answers: { question_0: 'Postgres' } })).toBe(409)
  expect(await questionItemsOf(chat)).toHaveLength(1)

  const live = await messagesOf(chat)
  await zeroDrizzle(schema, database).transaction((tx) => rebuildMessages(tx, { chatId: chat }))
  expect(await messagesOf(chat)).toEqual(live)
})

test('on a Spyria runtime chat another member who may prompt answers, a member without a key cannot', async () => {
  await workspaceHost()
  await database.$client`delete from llm_credentials where user_id = ${bob}`
  const chat = await newRuntimeChat({ participants: [{ memberId: bob, roleId: 'prompter' }] })
  const frames = await stack.subscribedFrames(chat)
  const asked = await prompt(chat, 'stub:ask')
  const questionId = await askedIn(frames)
  expect(questionsIn(frames)[0]?.question).toMatchObject({
    kind: 'question',
    toolCallId: 'ask-1',
    questions: [{ id: 'answer', text: 'Which database should we use?', free: true }],
  })

  expect(await answer(chat, questionId, { answers: { answer: 'SQLite' } }, bob)).toBe(403)
  await addLlmKey(bob, 'OpenAI')
  expect(await answer(chat, questionId, { answers: {}, free: { answer: 'Buildkite' } }, bob)).toBe(200)
  expect(await answer(chat, questionId, { answers: { answer: 'Postgres' } })).toBe(409)
  const replies = await finished(asked, chat)
  expect(replies.map(({ body }) => body)).toEqual([
    '[t1]',
    'tool',
    'question',
    'answer:The member answered: Buildkite Hello from the stub (model spyria/mistral/mistral-medium-latest, mode default).',
  ])
  expect(replies[2]?.step).toMatchObject({
    type: 'question',
    answers: {},
    free: { answer: 'Buildkite' },
    answeredBy: bob,
  })
})

test('Stop while a question waits stores it closed as stopped, a late answer is refused, the next prompt works', async () => {
  await machine()
  const chat = await newRuntimeChat({ harness: 'claude-code' })
  const frames = await stack.subscribedFrames(chat)
  const asked = await prompt(chat, 'stub:ask')
  const questionId = await askedIn(frames)
  expect(await mutate(aliceInAcme, 'conversation.stopAgent', { workspaceId: acme, chatId: chat })).toEqual(succeeded)
  await ended(asked, chat)
  await waitFor(async () => (await questionItemsOf(chat)).length === 1)
  const [text, ...stopped] = await repliesTo(asked)
  expect(text).toMatchObject({ kind: 'agent', body: '[t1]' })
  expect(stopped.map(({ kind, body }) => `${kind}:${body}`).toSorted()).toEqual([
    'notice:Stopped by Alice',
    'step:question',
  ])
  expect(stopped.find(({ kind }) => kind === 'step')?.step).toMatchObject({
    type: 'question',
    questionId,
    closed: 'stopped',
  })
  expect(await answer(chat, questionId, { answers: { question_0: 'SQLite' } })).toBe(409)
  expect((await finished(await prompt(chat, 'Carry on'), chat)).at(-1)?.body).toContain('[t2] ')
})

test('a question in a delegated sub-conversation is answered with the assumption and stored in the delegation', async () => {
  const { host, relay } = await workspaceHost()
  const chat = await newRuntimeChat()
  stack.setFakeLlmScript({ delegateRoute: { tier: 'small', confidence: 'high', effort: 'low' } })
  const parent = await prompt(chat, 'stub:long')
  await stack.commandShown(parent)
  const token = (relay.created[0] as { secrets: { SPYRIA_LLM_TOKEN: { value: string } } }).secrets.SPYRIA_LLM_TOKEN
    .value
  const delegated = await host.modelCall({
    path: '/mcp/router',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'delegate', arguments: { task: 'stub:ask', effort: 'small' } },
    }),
  })
  const assumption = 'No member is available; decide yourself and state your assumption.'
  expect(JSON.parse(delegated.body).result.content[0].text).toContain(`answer:The member answered: ${assumption} `)
  await waitFor(async () => (await questionItemsOf(chat)).length === 1)
  expect((await questionItemsOf(chat))[0]?.step).toMatchObject({
    type: 'question',
    free: { answer: assumption },
    delegation: { model: 'mistral/mistral-small-latest' },
  })
  expect(await mutate(aliceInAcme, 'conversation.stopAgent', { workspaceId: acme, chatId: chat })).toEqual(succeeded)
  await waitFor(async () => (await turnOf(chat)) === null)
})

const hasKey = async (userId: string) =>
  (await database.$client`select 1 from llm_credentials where user_id = ${userId}`).length > 0
const postedAs = async (path: string, body: object, userId: string) => {
  if (!(await hasKey(userId))) await addLlmKey(userId, 'OpenAI')
  const response = await app.request(path, {
    method: 'POST',
    headers: { authorization: `Bearer ${await sessionTokenOf(database, acme, userId)}` },
    body: JSON.stringify(body),
  })
  return { status: response.status, error: (await response.json().catch(() => ({}))).error }
}
const refused = { status: 403, error: 'missing_chat_permission' }

test.each(chatAccessRows(['prompter', 'editor', 'owner', 'public']))(
  'answering a question needs chat.post before the runtime rules: $name',
  async (role) => {
    const { userId, isAllowed, isPublic } = role
    const chat = await chatAs(role)
    expect(await postedAs(`/api/chats/${chat}/questions/question-1`, { approve: true }, userId)).toEqual(
      !isAllowed ? refused : isPublic ? { status: 403, error: undefined } : { status: 409, error: undefined },
    )
  },
)

test('a chat that does not exist is refused like a chat the member cannot read', async () => {
  expect(await postedAs('/api/chats/chat-missing/questions/question-1', { approve: true }, alice)).toEqual(refused)
})
