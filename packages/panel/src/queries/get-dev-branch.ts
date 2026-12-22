import type { Snapshot } from '@spyria/db'
import type { ChatId, MemberId, WorkspaceId } from '@spyria/kernel'
import { panelChatIn } from './panel-chat.ts'

export const getDevBranch = (workspaceId: WorkspaceId, chatId: ChatId, viewerId: MemberId) => (snapshot: Snapshot) => {
  const chat = panelChatIn(snapshot, workspaceId, chatId)
  return {
    hasRepository: chat !== undefined && chat.repository !== null,
    isOwner: chat?.ownerId === viewerId,
    isTurnRunning: Boolean(chat?.agentTurnMessageId),
    workingBranch: chat?.gitBranch ?? null,
    baseBranch: chat?.baseBranch ?? null,
  }
}
