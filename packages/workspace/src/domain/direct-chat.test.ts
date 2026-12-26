import { expect, test } from 'bun:test'
import { ChatNotFound, chatId, DirectChatStaysBetweenTwo, memberId } from '@spyria/kernel'
import { archivedChat } from './chat.ts'
import {
  directChat,
  directChatIdOf,
  requireDirectChatOf,
  requireFileableIn,
  requireNotDirectChatFor,
  requireOrdinaryChatId,
} from './direct-chat.ts'
import {
  DirectChatNotArchivable,
  DirectChatOutsideProjects,
  NoDirectChatWithSelf,
  NotTheirDirectChat,
  ReservedChatId,
} from './errors.ts'
import { acme, chatInAcme, projectInAcme } from './testing.ts'

const alice = memberId('alice')
const bob = memberId('bob')
const lee = memberId('lee')

test('a pair of members has one direct message, whichever of them opens it', () => {
  expect(directChatIdOf(alice, bob)).toBe(directChatIdOf(bob, alice))
  expect(directChatIdOf(alice, bob)).not.toBe(directChatIdOf(alice, lee))
})

test('nobody has a direct message with themselves', () => {
  expect(() => directChatIdOf(alice, alice)).toThrow(NoDirectChatWithSelf)
})

test('a direct message is a channel only its two members can reach, owned by the member who opened it', () => {
  expect(directChat({ workspaceId: acme, ownerId: bob, memberId: alice })).toMatchObject({
    id: directChatIdOf(alice, bob),
    workspaceId: acme,
    type: 'channel',
    visibility: 'direct',
    ownerId: bob,
    archived: false,
    mode: null,
  })
})

test('the ids of direct messages are kept from every other chat', () => {
  expect(() => requireOrdinaryChatId(directChatIdOf(alice, bob))).toThrow(ReservedChatId)
  expect(() => requireOrdinaryChatId('dm-anything')).toThrow(ReservedChatId)
  expect(requireOrdinaryChatId('chat-1')).toBe(chatId('chat-1'))
})

test('a chat under the id of a pair is theirs only when it is a direct message one of them opened', () => {
  const opened = directChat({ workspaceId: acme, ownerId: bob, memberId: alice })
  expect(requireDirectChatOf(opened, [alice, bob])).toBe(opened)
  expect(() => requireDirectChatOf({ ...opened, visibility: 'private' }, [alice, bob])).toThrow(NotTheirDirectChat)
  expect(() => requireDirectChatOf({ ...opened, ownerId: lee }, [alice, bob])).toThrow(NotTheirDirectChat)
})

test('a direct message cannot be archived', () => {
  expect(() => archivedChat(directChat({ workspaceId: acme, ownerId: bob, memberId: alice }))).toThrow(
    DirectChatNotArchivable,
  )
})

test('a direct message stays outside every project, while any other chat can be filed in one', () => {
  const opened = directChat({ workspaceId: acme, ownerId: bob, memberId: alice })
  expect(() => requireFileableIn(opened, projectInAcme.id)).toThrow(DirectChatOutsideProjects)
  expect(() => requireFileableIn(opened, null)).not.toThrow()
  expect(() => requireFileableIn(chatInAcme, projectInAcme.id)).not.toThrow()
  expect(() => requireFileableIn(undefined, projectInAcme.id)).not.toThrow()
})

test('a direct message refuses a change as one between its two members to them, and is not found by anyone else', () => {
  const opened = directChat({ workspaceId: acme, ownerId: bob, memberId: alice })
  expect(() => requireNotDirectChatFor(opened, ['chat.read', 'chat.post'])).toThrow(DirectChatStaysBetweenTwo)
  expect(() => requireNotDirectChatFor(opened, [])).toThrow(ChatNotFound)
  expect(() => requireNotDirectChatFor(chatInAcme, [])).not.toThrow()
})
