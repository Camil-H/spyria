import { DomainError, errorKind } from './errors.ts'
import type { ChatId, MemberId } from './ids.ts'
import { isExternalGuestRole } from './workspace-access.ts'

export const chatPermissions = [
  'chat.read',
  'chat.post',
  'session.configure',
  'tools.manage',
  'members.invite',
  'members.manage',
  'chat.admin',
] as const
export type ChatPermission = (typeof chatPermissions)[number]
export type ChatVisibility = 'public' | 'private' | 'direct'
type ChatRoleId = 'owner' | 'editor' | 'prompter' | 'reader'
export type ChatRole = Readonly<{ id: string; name: string; permissions: readonly ChatPermission[] }>

export const builtInChatRoles: readonly (ChatRole & { id: ChatRoleId })[] = [
  { id: 'owner', name: 'Owner', permissions: chatPermissions },
  { id: 'editor', name: 'Editor', permissions: ['chat.read', 'chat.post', 'session.configure', 'members.invite'] },
  { id: 'prompter', name: 'Prompter', permissions: ['chat.read', 'chat.post'] },
  { id: 'reader', name: 'Reader', permissions: ['chat.read'] },
]

export const visibilityOf = (type: 'channel' | 'runtime'): ChatVisibility => (type === 'channel' ? 'public' : 'private')

const publicChatPermissions: readonly ChatPermission[] = ['chat.read', 'chat.post']

export const permissionsOf = (
  chat: { visibility: ChatVisibility },
  role: { permissions: readonly ChatPermission[] } | undefined,
  workspaceRoleId: string,
): readonly ChatPermission[] =>
  role?.permissions ??
  (chat.visibility === 'public' && !isExternalGuestRole(workspaceRoleId) ? publicChatPermissions : [])

export const isDirectChat = (chat: { visibility: ChatVisibility }) => chat.visibility === 'direct'

export const DirectChatStaysBetweenTwo = errorKind(
  'direct_chat_stays_between_two',
  () => 'A direct message stays between its two members',
  DomainError,
)

export const requireNotDirectChat = (chat: { visibility: ChatVisibility }) => {
  if (isDirectChat(chat)) throw new DirectChatStaysBetweenTwo()
}

export const can = (permissions: readonly ChatPermission[], permission: ChatPermission) =>
  permissions.includes(permission)

export const canGrant = (ownPermissions: readonly ChatPermission[], role: { permissions: readonly ChatPermission[] }) =>
  role.permissions.every((permission) => can(ownPermissions, permission))

export const isRoleAllowedIn = (
  chat: { visibility: ChatVisibility },
  role: { permissions: readonly ChatPermission[] },
) => canGrant(role.permissions, { permissions: chat.visibility === 'public' ? publicChatPermissions : [] })

export const MissingChatPermission = errorKind(
  'missing_chat_permission',
  (permission: ChatPermission) => `You need the ${permission} permission on this chat`,
  DomainError,
)

export const requireChatPermission = async (
  chats: { permissions(chatId: ChatId, memberId: MemberId): Promise<readonly ChatPermission[]> },
  chatId: ChatId,
  memberId: MemberId,
  permission: ChatPermission,
) => {
  const permissions = await chats.permissions(chatId, memberId)
  if (!can(permissions, permission)) throw new MissingChatPermission(permission)
  return permissions
}
