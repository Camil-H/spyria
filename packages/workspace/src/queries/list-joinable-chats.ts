import { chatParticipantsIn, participantIn, type Snapshot } from '@spyria/db'
import type { ChatId, MemberId, WorkspaceId } from '@spyria/kernel'

export type JoinableChat = Readonly<{
  id: ChatId
  type: 'channel' | 'runtime'
  name: string
  memberCount: number
}>

export const listJoinableChats =
  (workspaceId: WorkspaceId, viewerId: MemberId) =>
  (snapshot: Snapshot): readonly JoinableChat[] => {
    const isParticipant = participantIn(snapshot, workspaceId, viewerId)
    return snapshot.chats
      .filter(
        (chat) =>
          chat.workspaceId === workspaceId && chat.visibility === 'public' && !chat.archived && !isParticipant(chat),
      )
      .map((chat) => ({
        id: chat.id,
        type: chat.type,
        name: chat.name,
        memberCount: chatParticipantsIn(snapshot, workspaceId, chat.id).length,
      }))
  }
