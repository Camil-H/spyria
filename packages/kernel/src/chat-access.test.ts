import { expect, test } from 'bun:test'
import {
  builtInChatRoles,
  type ChatPermission,
  can,
  canGrant,
  DirectChatStaysBetweenTwo,
  directChatIdOfPair,
  directChatPartnerOf,
  isDirectChat,
  isRoleAllowedIn,
  MissingChatPermission,
  permissionsOf,
  requireChatPermission,
  requireNotDirectChat,
  visibilityOf,
} from './chat-access.ts'
import { chatId, memberId } from './ids.ts'
import { externalGuestRoleId, memberRoleId } from './workspace-access.ts'

const roleNamed = (id: string) => builtInChatRoles.find((role) => role.id === id)
const permissionsOfRole = (id: string) => roleNamed(id)?.permissions

test('the built-in roles grant their permission sets and every role reads', () => {
  expect(permissionsOfRole('owner')).toEqual([
    'chat.read',
    'chat.post',
    'session.configure',
    'tools.manage',
    'members.invite',
    'members.manage',
    'chat.admin',
  ])
  expect(permissionsOfRole('editor')).toEqual(['chat.read', 'chat.post', 'session.configure', 'members.invite'])
  expect(permissionsOfRole('prompter')).toEqual(['chat.read', 'chat.post'])
  expect(permissionsOfRole('reader')).toEqual(['chat.read'])
  expect(builtInChatRoles.map((role) => role.name)).toEqual(['Owner', 'Editor', 'Prompter', 'Reader'])
})

test('a participant gets the permissions of their role, whatever the visibility', () => {
  const reader = roleNamed('reader')
  expect(permissionsOf({ visibility: 'public' }, reader, memberRoleId)).toEqual(['chat.read'])
  expect(permissionsOf({ visibility: 'private' }, roleNamed('owner'), memberRoleId)).toContain('chat.admin')
  expect(permissionsOf({ visibility: 'public' }, reader, externalGuestRoleId)).toEqual(['chat.read'])
})

test('a non-participant reads and posts in a public channel and gets nothing in a private chat', () => {
  expect(permissionsOf({ visibility: 'public' }, undefined, memberRoleId)).toEqual(['chat.read', 'chat.post'])
  expect(permissionsOf({ visibility: 'private' }, undefined, memberRoleId)).toEqual([])
})

test('an external guest gets nothing in a public chat they are not a participant of', () => {
  expect(permissionsOf({ visibility: 'public' }, undefined, externalGuestRoleId)).toEqual([])
})

test('can checks one permission of a set', () => {
  const prompter = roleNamed('prompter')?.permissions ?? []
  expect(
    (['chat.read', 'chat.post', 'session.configure'] as ChatPermission[]).map((permission) =>
      can(prompter, permission),
    ),
  ).toEqual([true, true, false])
})

test('channels are public and runtime chats private', () => {
  expect([visibilityOf('channel'), visibilityOf('runtime')]).toEqual(['public', 'private'])
})

test('requireChatPermission passes a member holding the permission and names the missing one otherwise', async () => {
  const chats = { permissions: async () => ['chat.read' as const] }
  const [chat, member] = [chatId('chat-1'), memberId('member-1')]
  await requireChatPermission(chats, chat, member, 'chat.read')
  await expect(requireChatPermission(chats, chat, member, 'chat.post')).rejects.toBeInstanceOf(MissingChatPermission)
  await expect(requireChatPermission(chats, chat, member, 'chat.post')).rejects.toMatchObject({
    code: 'missing_chat_permission',
    message: 'You need the chat.post permission on this chat',
  })
})

test('a role can be granted only when its permissions are within the granter’s own', () => {
  const grantableBy = (granterRoleId: string) =>
    builtInChatRoles.filter((role) => canGrant(permissionsOfRole(granterRoleId) ?? [], role)).map((role) => role.id)
  expect(grantableBy('owner')).toEqual(['owner', 'editor', 'prompter', 'reader'])
  expect(grantableBy('editor')).toEqual(['editor', 'prompter', 'reader'])
  expect(grantableBy('prompter')).toEqual(['prompter', 'reader'])
  expect(grantableBy('reader')).toEqual(['reader'])
})

test('a public chat allows only roles that keep its read and post access, a private chat allows every role', () => {
  const allowedIn = (visibility: 'public' | 'private') =>
    builtInChatRoles.filter((role) => isRoleAllowedIn({ visibility }, role)).map((role) => role.id)
  expect(allowedIn('public')).toEqual(['owner', 'editor', 'prompter'])
  expect(allowedIn('private')).toEqual(['owner', 'editor', 'prompter', 'reader'])
})

test('a direct message gives nothing to a member outside it and keeps every member change out', () => {
  expect(permissionsOf({ visibility: 'direct' }, undefined, memberRoleId)).toEqual([])
  expect(isDirectChat({ visibility: 'direct' })).toBe(true)
  expect(isDirectChat({ visibility: 'private' })).toBe(false)
  expect(() => requireNotDirectChat({ visibility: 'direct' })).toThrow(DirectChatStaysBetweenTwo)
  expect(() => requireNotDirectChat({ visibility: 'private' })).not.toThrow()
})

test('a direct message id names the same pair from either side, and gives each member the other one', () => {
  const alice = memberId('alice')
  const bob = memberId('bob')
  const hyphenated = memberId('alice-2')
  expect(directChatIdOfPair(alice, bob)).toBe(directChatIdOfPair(bob, alice))
  expect(directChatPartnerOf(directChatIdOfPair(alice, bob), alice)).toBe(bob)
  expect(directChatPartnerOf(directChatIdOfPair(alice, bob), bob)).toBe(alice)
  expect(directChatPartnerOf(directChatIdOfPair(alice, hyphenated), alice)).toBe(hyphenated)
  expect(directChatPartnerOf(directChatIdOfPair(alice, hyphenated), hyphenated)).toBe(alice)
  expect(directChatPartnerOf(directChatIdOfPair(alice, bob), memberId('lee'))).toBeUndefined()
  expect(directChatPartnerOf(chatId('chat-alice-bob'), alice)).toBeUndefined()
})
