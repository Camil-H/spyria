import { type ChatId, type MemberId, type MessageId, messageId, systemActor, type WorkspaceId } from '@spyria/kernel'
import type {
  AgentChat,
  AgentClient,
  AgentEventSockets,
  AgentRuntimes,
  RepositoryCheckouts,
  SessionClassifier,
} from '../contracts/agent.ts'
import type { ConversationTransactor, UnitOfWork } from '../contracts/transactor.ts'
import { expiredPromptNotice, hasOutlivedWait, unavailableNotices } from '../domain/agent-events.ts'
import { ChatFrozen } from '../domain/errors.ts'
import { isFrozen, type Message, newMessage } from '../domain/message.ts'
import { MessageBody } from '../domain/message-body.ts'
import { type BudgetPeriod, noLlmKeyNoticeOf, noLongerPromptsNoticeOf } from '../domain/model-call-failures.ts'
import { mayPrompt } from './chat-repository-access.ts'
import { afterLoopTurn } from './dev-loop-turns.ts'
import { cancelToolApprovalsOf } from './pending-approvals.ts'
import { forgetDelegationsOf } from './running-delegations.ts'

const agentTurnJob = 'agent.turn'
const frozenChatNotice = new ChatFrozen().message
type NoticeOf = (hasReply: boolean) => string | undefined
export type AgentDependencies = {
  transactor: ConversationTransactor
  runtimes: AgentRuntimes
  agentClient: AgentClient
  eventSockets: AgentEventSockets
  classifier?: SessionClassifier
  checkouts?: RepositoryCheckouts
  fixedLlm?: { model: string }
  resumeAfterMilliseconds?: number
  devLoopPollMilliseconds?: number
  approvalWindowMilliseconds?: number
  deployment?: string
  usedUpBudgetPeriodOf?: (workspaceId: WorkspaceId, memberId: MemberId) => Promise<BudgetPeriod | null>
  onTurnPrompter?: (chat: AgentChat, prompterId: MemberId) => void
}

export const appendNotice = ({ messages }: UnitOfWork, prompt: Message, text: string) =>
  messages.record({
    type: 'message.replied',
    actor: systemActor(agentTurnJob, prompt.authorId),
    message: newMessage({
      id: messageId(crypto.randomUUID()),
      workspaceId: prompt.workspaceId,
      chatId: prompt.chatId,
      kind: 'notice',
      authorId: null,
      body: MessageBody(text),
      createdAt: new Date(),
      replyToId: prompt.id,
    }),
  })

export const pickUp = (messages: UnitOfWork['messages'], prompt: Message) =>
  messages.record({
    type: 'message.picked_up',
    actor: systemActor(agentTurnJob, prompt.authorId),
    message: { ...prompt, pickedUpAt: new Date() },
  })

export const requeue = async ({ messages, agentTurns }: UnitOfWork, promptId: MessageId) => {
  const prompt = await messages.get(promptId)
  if (prompt.pickedUpAt === null || (await agentTurns.lock(prompt.chatId)) === promptId) return
  await messages.record({
    type: 'message.requeued',
    actor: systemActor(agentTurnJob, prompt.authorId),
    message: { ...prompt, pickedUpAt: null },
  })
}

const skipPrompt = async (unitOfWork: UnitOfWork, prompt: Message, notice: string) => {
  await appendNotice(unitOfWork, prompt, notice)
  await afterLoopTurn(unitOfWork, prompt.id)
}

export const noticeWaitingPrompts = async (unitOfWork: UnitOfWork, chatId: ChatId, text: string) => {
  await unitOfWork.agentTurns.lock(chatId)
  for (const prompt of await unitOfWork.agentTurns.waitingPrompts(chatId))
    if (!(await unitOfWork.agentTurns.hasNotice(prompt.id, [text]))) await appendNotice(unitOfWork, prompt, text)
}

export const requestNextPrompt = async ({ agentTurns, agentJobs }: UnitOfWork, chatId: ChatId) => {
  const next = await agentTurns.nextPrompt(chatId)
  if (next) await agentJobs.prompt(next)
}

export const beginAgentTurn = async (
  unitOfWork: UnitOfWork,
  chatId: ChatId,
  resumedPromptId?: MessageId,
): Promise<Message | undefined> => {
  const { agentTurns, members } = unitOfWork
  const heldPromptId = await agentTurns.lock(chatId)
  if (heldPromptId !== null) return heldPromptId === resumedPromptId ? unitOfWork.messages.get(heldPromptId) : undefined
  const prompt = await agentTurns.nextPrompt(chatId)
  if (prompt && isFrozen(await unitOfWork.chats.get(chatId))) {
    await skipPrompt(unitOfWork, prompt, frozenChatNotice)
    return beginAgentTurn(unitOfWork, chatId)
  }
  if (prompt && hasOutlivedWait(prompt, Date.now()) && (await agentTurns.hasNotice(prompt.id, unavailableNotices))) {
    await skipPrompt(unitOfWork, prompt, expiredPromptNotice)
    return beginAgentTurn(unitOfWork, chatId)
  }
  if (prompt?.authorId && !(await mayPrompt(unitOfWork, chatId, prompt.authorId))) {
    await skipPrompt(unitOfWork, prompt, noLongerPromptsNoticeOf(await members.displayNameOf(prompt.authorId)))
    return beginAgentTurn(unitOfWork, chatId)
  }
  const needsLlmKey = !(await unitOfWork.chats.get(chatId)).localSession
  if (prompt?.authorId && needsLlmKey && !(await members.hasLlmCredential(prompt.authorId))) {
    await skipPrompt(unitOfWork, prompt, noLlmKeyNoticeOf(await members.displayNameOf(prompt.authorId)))
    return beginAgentTurn(unitOfWork, chatId)
  }
  if (!prompt) return undefined
  await agentTurns.set(chatId, prompt)
  if (prompt.pickedUpAt === null) await pickUp(unitOfWork.messages, prompt)
  return prompt
}

export const releaseAgentTurn = async (unitOfWork: UnitOfWork, chatId: ChatId, promptId: MessageId) => {
  if ((await unitOfWork.agentTurns.lock(chatId)) !== promptId) return
  await unitOfWork.agentTurns.set(chatId, null)
  await requeue(unitOfWork, promptId)
}

const finishAgentTurn = async (unitOfWork: UnitOfWork, chatId: ChatId, promptId: MessageId, noticeOf: NoticeOf) => {
  const answeredPromptId = (await unitOfWork.agentTurns.replyTarget(chatId)) ?? promptId
  await unitOfWork.agentTurns.set(chatId, null)
  await unitOfWork.delegations.stopRunning(chatId, promptId)
  forgetDelegationsOf(promptId)
  cancelToolApprovalsOf(promptId)
  const notice = noticeOf(await unitOfWork.agentTurns.hasReply(answeredPromptId))
  if (notice) await appendNotice(unitOfWork, await unitOfWork.messages.get(answeredPromptId), notice)
  await afterLoopTurn(unitOfWork, promptId)
  await requestNextPrompt(unitOfWork, chatId)
}

export const closeAgentTurn = async (
  unitOfWork: UnitOfWork,
  chatId: ChatId,
  promptId: MessageId,
  noticeOf: NoticeOf,
) => {
  if ((await unitOfWork.agentTurns.lock(chatId)) === promptId)
    await finishAgentTurn(unitOfWork, chatId, promptId, noticeOf)
}
