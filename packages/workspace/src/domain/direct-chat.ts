import {
  type ChatId,
  ChatNotFound,
  type ChatPermission,
  can,
  chatId,
  directChatIdOfPair,
  directChatIdPrefix,
  isDirectChat,
  type MemberId,
  type ProjectId,
  requireNotDirectChat,
  type WorkspaceId,
} from '@spyria/kernel'
import type { Chat } from './chat.ts'
import { DirectChatOutsideProjects, NoDirectChatWithSelf, NotTheirDirectChat, ReservedChatId } from './errors.ts'
import { Name } from './name.ts'

export const directChatIdOf = (firstMemberId: MemberId, secondMemberId: MemberId): ChatId => {
  if (firstMemberId === secondMemberId) throw new NoDirectChatWithSelf()
  return directChatIdOfPair(firstMemberId, secondMemberId)
}

export const requireOrdinaryChatId = (id: string) => {
  if (id.startsWith(directChatIdPrefix)) throw new ReservedChatId(id)
  return chatId(id)
}

export const requireDirectChatOf = (chat: Chat, memberIds: readonly MemberId[]) => {
  if (!isDirectChat(chat) || !memberIds.includes(chat.ownerId)) throw new NotTheirDirectChat()
  return chat
}

export const requireFileableIn = (chat: Chat | undefined, projectId: ProjectId | null) => {
  if (projectId !== null && chat && isDirectChat(chat)) throw new DirectChatOutsideProjects()
}

export const requireNotDirectChatFor = (chat: Chat, actorPermissions: readonly ChatPermission[]) => {
  if (isDirectChat(chat) && !can(actorPermissions, 'chat.read')) throw new ChatNotFound(chat.id)
  requireNotDirectChat(chat)
}

export const directChat = ({
  workspaceId,
  ownerId,
  memberId,
}: {
  workspaceId: WorkspaceId
  ownerId: MemberId
  memberId: MemberId
}): Chat => ({
  id: directChatIdOf(ownerId, memberId),
  workspaceId,
  type: 'channel',
  visibility: 'direct',
  name: Name('Direct message'),
  ownerId,
  archived: false,
  model: null,
  reasoningEffort: null,
  mode: null,
  gitBranch: null,
  repository: null,
  baseBranch: null,
  startBranch: null,
  originChatId: null,
})
