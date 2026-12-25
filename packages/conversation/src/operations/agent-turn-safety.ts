import type { MessageId, WorkspaceId } from '@spyria/kernel'
import type { AgentChat } from '../contracts/agent.ts'
import type { ConversationTransactor } from '../contracts/transactor.ts'
import {
  agentNotices,
  offlineHostTurnMilliseconds,
  reopenedTurnOutcomeOf,
  silentTurnMilliseconds,
  type TurnOutcome,
  turnEndNoticeOf,
} from '../domain/agent-events.ts'
import { type AgentDependencies, closeAgentTurn } from './agent-turn.ts'
import { runningDelegations } from './running-delegations.ts'

const failUntrackedDelegations = async (
  { transactor, runtimes, agentClient }: AgentDependencies,
  workspaceId: WorkspaceId,
) => {
  const running = await transactor.run(({ delegations }) => delegations.running())
  for (const { id, chatId, conversationId } of running.filter(({ id }) => !runningDelegations.has(id))) {
    await transactor.run(({ delegations }) => delegations.update(id, { status: 'failed' }))
    const endpoint = conversationId ? await runtimes.endpointOf({ workspaceId, chatId }) : undefined
    if (endpoint && conversationId) await agentClient.interrupt({ ...endpoint, conversationId }).catch(() => undefined)
  }
}

const closeWithNotice = (transactor: ConversationTransactor, chat: AgentChat, promptId: MessageId, notice: string) =>
  transactor.run((unitOfWork) => closeAgentTurn(unitOfWork, chat.chatId, promptId, () => notice))

export const sweepAgentTurns = async (
  { transactor, runtimes, agentClient, eventSockets }: AgentDependencies,
  { workspaceId, now }: { workspaceId: WorkspaceId; now: number },
) => {
  for (const { chatId, promptId, lastEventAt } of await transactor.run(({ agentTurns }) => agentTurns.active())) {
    const chat = { workspaceId, chatId }
    const endpoint = await runtimes.endpointOf(chat)
    const isSilent = now - lastEventAt >= silentTurnMilliseconds
    const executionStatus =
      isSilent && endpoint?.conversationId
        ? await agentClient.statusOf({ ...endpoint, conversationId: endpoint.conversationId }).catch(() => undefined)
        : undefined
    if (executionStatus === 'running') await runtimes.touch(chat)
    else if (
      endpoint ? isSilent : now - lastEventAt >= offlineHostTurnMilliseconds || !(await runtimes.isWaitingOnHost(chat))
    ) {
      eventSockets.stopStreaming(chat, promptId)
      await closeWithNotice(transactor, chat, promptId, endpoint ? agentNotices.noResponse : agentNotices.stoppedEarly)
    }
  }
  await failUntrackedDelegations({ transactor, runtimes, agentClient, eventSockets }, workspaceId)
  await transactor.run(({ agentJobs }) => agentJobs.sweepLater())
}

export const reopenAgentTurn = async (
  { transactor, runtimes, agentClient }: AgentDependencies,
  chat: AgentChat,
  closedPromptId?: string,
) => {
  const promptId = await transactor.run(({ agentTurns }) => agentTurns.lock(chat.chatId))
  if (promptId === null || (closedPromptId && promptId !== closedPromptId)) return undefined
  const endpoint = await runtimes.endpointOf(chat)
  if (!endpoint && (await runtimes.isWaitingOnHost(chat))) return undefined
  const conversation = endpoint?.conversationId ? { ...endpoint, conversationId: endpoint.conversationId } : undefined
  const executionStatus = conversation && (await agentClient.statusOf(conversation))
  if (executionStatus === 'running') await runtimes.touch(chat)
  if (conversation && executionStatus !== undefined)
    return { conversation, promptId, outcome: reopenedTurnOutcomeOf(executionStatus) }
  await closeWithNotice(transactor, chat, promptId, agentNotices.stoppedEarly)
  return undefined
}

export const closeReopenedTurn = (
  { transactor }: AgentDependencies,
  { chat, promptId, outcome }: { chat: AgentChat; promptId: MessageId; outcome: TurnOutcome },
) =>
  transactor.run((unitOfWork) =>
    closeAgentTurn(unitOfWork, chat.chatId, promptId, (hasReply) => turnEndNoticeOf(outcome, hasReply)),
  )
