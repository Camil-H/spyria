import { chatParticipantsIn, chatPermissionsIn, memberNamesIn, type Snapshot } from '@spyria/db'
import {
  type ChatId,
  can,
  canGrant,
  isDirectChat,
  isExternalGuestRole,
  isRoleAllowedIn,
  type MemberId,
  type WorkspaceId,
} from '@spyria/kernel'
import { panelChatIn } from './panel-chat.ts'

export const getMembers = (workspaceId: WorkspaceId, chatId: ChatId, viewerId: MemberId) => (snapshot: Snapshot) => {
  const chat = panelChatIn(snapshot, workspaceId, chatId)
  if (!chat) return undefined
  const memberName = memberNamesIn(snapshot, workspaceId)
  const permissions = chatPermissionsIn(snapshot, workspaceId, viewerId)(chat)
  const roles = snapshot.chatRoles
    .filter((role) => role.workspaceId === workspaceId)
    .toSorted((first, second) => second.permissions.length - first.permissions.length)
  const assignableRoles = roles.filter((role) => role.id !== 'owner' && isRoleAllowedIn(chat, role))
  const isOwner = (memberId: MemberId) => Number(memberId === chat.ownerId)
  const participants = chatParticipantsIn(snapshot, workspaceId, chatId)
  const participantIds = new Set(participants.map((participant) => participant.memberId))
  const externalGuestIds = new Set(
    snapshot.memberships
      .filter((membership) => membership.workspaceId === workspaceId && isExternalGuestRole(membership.role))
      .map((membership) => membership.memberId),
  )
  const avatarByMemberId = new Map(
    snapshot.memberships
      .filter((membership) => membership.workspaceId === workspaceId)
      .map((membership) => [membership.memberId, membership.avatar]),
  )
  const isOpenToMoreMembers = !isDirectChat(chat)
  const canManage = isOpenToMoreMembers && can(permissions, 'members.manage')
  return {
    members: participants
      .toSorted((first, second) => isOwner(second.memberId) - isOwner(first.memberId))
      .map(({ memberId, roleId }) => ({
        memberId,
        roleId,
        role: roles.find((role) => role.id === roleId)?.name ?? roleId,
        name: memberName(memberId),
        avatar: avatarByMemberId.get(memberId) ?? null,
        isOwner: memberId === chat.ownerId,
        isExternalGuest: externalGuestIds.has(memberId),
        canRemove: canManage && (chat.visibility === 'private' || externalGuestIds.has(memberId)),
      })),
    canManage,
    canLeave: participantIds.has(viewerId) && viewerId !== chat.ownerId,
    assignableRoles,
    invitableRoles:
      isOpenToMoreMembers && can(permissions, 'members.invite')
        ? assignableRoles.filter((role) => canGrant(permissions, role))
        : [],
    invitees: snapshot.memberships
      .filter(
        (membership) =>
          membership.workspaceId === workspaceId &&
          membership.removedAt === null &&
          !participantIds.has(membership.memberId),
      )
      .map(({ memberId }) => ({
        memberId,
        name: memberName(memberId),
        isExternalGuest: externalGuestIds.has(memberId),
      })),
  }
}
