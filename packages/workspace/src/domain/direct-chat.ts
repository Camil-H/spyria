import { type ChatId, chatId, type MemberId, type WorkspaceId } from '@spyria/kernel'
import type { Chat } from './chat.ts'
import { NoDirectChatWithSelf } from './errors.ts'
import { Name } from './name.ts'

export const directChatIdOf = (firstMemberId: MemberId, secondMemberId: MemberId): ChatId => {
  if (firstMemberId === secondMemberId) throw new NoDirectChatWithSelf()
  return chatId(`dm-${[firstMemberId, secondMemberId].toSorted().join('-')}`)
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
