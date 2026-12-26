import { expect, test } from 'bun:test'
import { chatId, memberId, messageId, workspaceId } from '@spyria/kernel'
import type { ConversationTransactor, UnitOfWork } from '../contracts/transactor.ts'
import type { Message } from '../domain/message.ts'
import type { AgentDependencies } from './agent-turn.ts'
import { promptAgent } from './prompt-agent.ts'

const chat = chatId('chat-1')
const promptId = messageId('prompt-1')

const chatUnfrozenAfterFirstRead = () => {
  let prompt = {
    id: promptId,
    chatId: chat,
    authorId: memberId('member-bob'),
    createdAt: new Date(),
    pickedUpAt: null,
    attachments: [],
  } as unknown as Message
  let turn: Message['id'] | null = null
  let chatReads = 0
  const recorded: string[] = []
  const startedRuntimes: unknown[] = []
  const unitOfWork = {
    messages: {
      get: async () => prompt,
      record: async (event: { type: string; message: Message }) => {
        recorded.push(event.type)
        prompt = event.message
      },
    },
    chats: {
      get: async () => {
        chatReads += 1
        return {
          type: 'runtime',
          isOwnerRemoved: chatReads === 1,
          localSession: false,
          archived: false,
          repository: null,
        }
      },
      permissions: async () => ['chat.post'],
    },
    agentTurns: {
      lock: async () => turn,
      nextPrompt: async () => (turn === null && prompt.pickedUpAt === null ? prompt : undefined),
      set: async (_: unknown, held: Message | null) => {
        turn = held?.id ?? null
      },
      hasNotice: async () => false,
    },
    members: { hasLlmCredential: async () => true },
  } as unknown as UnitOfWork
  const transactor: ConversationTransactor = { run: async (work) => work(unitOfWork) }
  const dependencies = {
    transactor,
    runtimes: { ensureRunning: async (started: unknown) => startedRuntimes.push(started) },
  } as unknown as AgentDependencies
  return { dependencies, recorded, startedRuntimes, turnOf: () => turn }
}

test('a chat unfrozen between the read and the turn releases the turn it took and runs the prompt again, without starting its runtime from the frozen read', async () => {
  const { dependencies, recorded, startedRuntimes, turnOf } = chatUnfrozenAfterFirstRead()
  const outcome = await promptAgent(dependencies, {
    workspaceId: workspaceId('acme'),
    messageId: promptId,
    isLastAttempt: false,
    isRetry: false,
  })
  expect(outcome).toEqual({ retryInMilliseconds: expect.any(Number) })
  expect(turnOf()).toBeNull()
  expect(recorded).toEqual(['message.picked_up', 'message.requeued'])
  expect(startedRuntimes).toEqual([])
})
