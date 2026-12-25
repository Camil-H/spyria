import type { MemberId, WorkspaceId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { directChat } from '../domain/direct-chat.ts'
import { requireActiveMember } from '../domain/member.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { workspaceId: WorkspaceId; memberId: MemberId; actorId: MemberId }

export const openDirectChat = ({ transactor }: Dependencies, { workspaceId, memberId, actorId }: Input) =>
  transactor.run(async ({ memberships, chats }) => {
    requireActiveMember(await memberships.get(actorId), actorId)
    requireActiveMember(await memberships.get(memberId), memberId)
    const chat = directChat({ workspaceId, ownerId: actorId, memberId })
    if (!(await chats.find(chat.id))) await chats.record({ type: 'chat.created', chat, actorId })
    for (const participantId of [actorId, memberId])
      await chats.includeParticipant({ chatId: chat.id, memberId: participantId, actorId })
  })
