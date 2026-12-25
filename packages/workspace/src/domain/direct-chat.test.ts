import { expect, test } from 'bun:test'
import { memberId } from '@spyria/kernel'
import { directChat, directChatIdOf } from './direct-chat.ts'
import { NoDirectChatWithSelf } from './errors.ts'
import { acme } from './testing.ts'

const alice = memberId('alice')
const bob = memberId('bob')

test('a pair of members has one direct message, whichever of them opens it', () => {
  expect(directChatIdOf(alice, bob)).toBe(directChatIdOf(bob, alice))
  expect(directChatIdOf(alice, bob)).not.toBe(directChatIdOf(alice, memberId('lee')))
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
