import { chatPermissionsIn, ownedBy, type Snapshot } from '@spyria/db'
import { type ChatId, can, type MemberId, type WorkspaceId } from '@spyria/kernel'
import { agentStatusOf, isAnswerableBy } from '../domain/agent-status.ts'
import { conversationChatIn } from './conversation-chat.ts'

const latestActivityIn = (snapshot: Snapshot, workspaceId: WorkspaceId, chatId: ChatId) =>
  snapshot.latestAgentActivity.find((message) => message.workspaceId === workspaceId && message.chatId === chatId)

export const getAgentStatus = (workspaceId: WorkspaceId, chatId: ChatId) => (snapshot: Snapshot) => {
  const chat = conversationChatIn(snapshot, workspaceId, chatId)
  if (chat?.type !== 'runtime') return null
  return agentStatusOf({
    isTurnActive: chat.agentTurnMessageId !== null,
    isRuntimeAsleep: snapshot.runtimes.some(
      (runtime) =>
        runtime.workspaceId === workspaceId &&
        runtime.chatId === chatId &&
        runtime.hostOnline &&
        (runtime.state === 'stopping' || runtime.state === 'stopped'),
    ),
    latestActivity: latestActivityIn(snapshot, workspaceId, chatId),
  })
}

export const isAgentWaitingOn =
  (workspaceId: WorkspaceId, chatId: ChatId, viewerId: MemberId) => (snapshot: Snapshot) => {
    const chat = conversationChatIn(snapshot, workspaceId, chatId)
    if (chat?.type !== 'runtime') return false
    const mayPrompt = chat.localSession
      ? chat.ownerId === viewerId
      : can(chatPermissionsIn(snapshot, workspaceId, viewerId)(chat), 'chat.post') &&
        snapshot.llmCredentials.some(ownedBy(workspaceId, viewerId))
    return isAnswerableBy(latestActivityIn(snapshot, workspaceId, chatId)?.step ?? null, {
      memberId: viewerId,
      mayPrompt,
    })
  }
