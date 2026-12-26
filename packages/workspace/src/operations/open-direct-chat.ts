import { isExternalGuestRole, type MemberId, MemberNotFound, type WorkspaceId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { directChat, requireDirectChatOf } from '../domain/direct-chat.ts'
import { requireActiveMember } from '../domain/member.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { workspaceId: WorkspaceId; memberId: MemberId; actorId: MemberId }

export const openDirectChat = ({ transactor }: Dependencies, { workspaceId, memberId, actorId }: Input) =>
  transactor.run(async ({ memberships, chats }) => {
    const actor = requireActiveMember(await memberships.get(actorId), actorId)
    if (isExternalGuestRole(actor.role) && !(await chats.sharesAChat([actorId, memberId])))
      throw new MemberNotFound(memberId)
    requireActiveMember(await memberships.get(memberId), memberId)
    const chat = directChat({ workspaceId, ownerId: actorId, memberId })
    const existing = await chats.find(chat.id)
    if (existing) requireDirectChatOf(existing, [actorId, memberId])
    else await chats.record({ type: 'chat.created', chat, actorId })
    for (const participantId of [actorId, memberId])
      await chats.includeParticipant({ chatId: chat.id, memberId: participantId, actorId })
  })
