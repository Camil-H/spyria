import { expect, test } from 'bun:test'
import { chatId, memberId, messageId, workspaceId } from '@spyria/kernel'
import {
  ChatArchived,
  ChatFrozen,
  InvalidQuotedMessage,
  InvalidThreadRoot,
  MessageDeleted,
  NoThreadsInRuntimeChat,
  NotMessageAuthor,
} from './errors.ts'
import {
  authorNameOf,
  type ConversationChat,
  deletedMessage,
  editedMessage,
  isAgentActivity,
  isChangeableBy,
  type Message,
  quotedMessageOf,
  requireOpenChat,
  threadRootOf,
} from './message.ts'
import { MessageBody } from './message-body.ts'

const alice = memberId('alice')
const bob = memberId('bob')
const editedAt = new Date('2026-10-01T12:00:00Z')

const messageByAlice: Message = {
  id: messageId('message'),
  workspaceId: workspaceId('acme'),
  chatId: chatId('chat'),
  kind: 'member',
  authorId: alice,
  body: MessageBody('Hello'),
  attachments: [],
  step: null,
  createdAt: new Date('2026-10-01T09:00:00Z'),
  editedAt: null,
  pickedUpAt: null,
  status: 'live',
  replyToId: null,
  threadRootId: null,
  quotedMessageId: null,
}

test('editedMessage and deletedMessage reject other members', () => {
  expect(() => editedMessage(messageByAlice, bob, MessageBody('Hi'), editedAt)).toThrow(NotMessageAuthor)
  expect(() => deletedMessage(messageByAlice, bob, editedAt)).toThrow(NotMessageAuthor)
})

test('editedMessage and deletedMessage reject the owner on a prompt the quality gates sent for them', () => {
  const loopPrompt: Message = {
    ...messageByAlice,
    step: { type: 'dev_loop_prompt', loopId: messageId('loop'), phase: 'command' },
  }
  expect(() => editedMessage(loopPrompt, alice, MessageBody('Hi'), editedAt)).toThrow(NotMessageAuthor)
  expect(() => deletedMessage(loopPrompt, alice, editedAt)).toThrow(NotMessageAuthor)
})

test('a member changes only their own messages: not a step card stored with them as author, nor a quality-gates prompt', () => {
  const qualityGatesPrompt: Message = {
    ...messageByAlice,
    step: { type: 'dev_loop_prompt', loopId: messageId('loop'), phase: 'command' },
  }
  const stepCard: Message = { ...messageByAlice, kind: 'step' }
  expect(isChangeableBy(messageByAlice, alice)).toBe(true)
  expect(isChangeableBy(messageByAlice, bob)).toBe(false)
  expect(isChangeableBy(stepCard, alice)).toBe(false)
  expect(isChangeableBy(qualityGatesPrompt, alice)).toBe(false)
  expect(isChangeableBy({ ...messageByAlice, kind: 'agent', authorId: null }, alice)).toBe(false)
  expect(() => editedMessage(stepCard, alice, MessageBody('Hi'), editedAt)).toThrow(NotMessageAuthor)
  expect(() => deletedMessage(stepCard, alice, editedAt)).toThrow(NotMessageAuthor)
})

test('deletedMessage turns a live message into a tombstone that keeps its body and drops its attachments', () => {
  const photo = { id: 'attachment-1', name: 'photo.png', mediaType: 'image/png', size: 2048 }
  expect(deletedMessage({ ...messageByAlice, attachments: [photo] }, alice, editedAt)).toEqual({
    ...messageByAlice,
    status: 'deleted',
    body: MessageBody('Hello'),
    attachments: [],
    deletedAt: editedAt,
  })
})

test('a deleted message can be neither edited nor deleted', () => {
  const deleted = deletedMessage(messageByAlice, alice, editedAt)
  expect(() => editedMessage(deleted, alice, MessageBody('Hi'), editedAt)).toThrow(MessageDeleted)
  expect(() => deletedMessage(deleted, alice, editedAt)).toThrow(MessageDeleted)
})

const channel: ConversationChat = {
  workspaceId: workspaceId('acme'),
  name: 'Welcome',
  type: 'channel',
  visibility: 'public',
  harness: null,
  ownerId: alice,
  localSession: null,
  repository: null,
  baseBranch: null,
  gitBranch: null,
  toolServersOff: [],
  isOwnerRemoved: false,
  archived: false,
}

test('threadRootOf accepts a top-level message of the same channel that is not deleted', () => {
  expect(threadRootOf(channel, chatId('chat'), messageByAlice)).toBe(messageId('message'))
})

test.each<[string, Message | undefined, string]>([
  ['a missing message', undefined, 'chat'],
  ['a message of another chat', messageByAlice, 'chat-other'],
  ['a reply', { ...messageByAlice, threadRootId: messageId('root') }, 'chat'],
  ['a deleted message', { ...messageByAlice, status: 'deleted', deletedAt: editedAt }, 'chat'],
])('threadRootOf refuses %s', (_, root, chat) => {
  expect(() => threadRootOf(channel, chatId(chat), root)).toThrow(InvalidThreadRoot)
})

test('threadRootOf refuses any root in a runtime chat', () => {
  expect(() => threadRootOf({ ...channel, type: 'runtime' }, chatId('chat'), messageByAlice)).toThrow(
    NoThreadsInRuntimeChat,
  )
})

test('requireOpenChat refuses a runtime chat whose owner was removed and allows any other, channels included', () => {
  expect(() => requireOpenChat({ ...channel, type: 'runtime', isOwnerRemoved: true })).toThrow(ChatFrozen)
  expect(() => requireOpenChat({ ...channel, type: 'runtime' })).not.toThrow()
  expect(() => requireOpenChat({ ...channel, isOwnerRemoved: true })).not.toThrow()
})

test('requireOpenChat refuses an archived chat, channel or runtime, before checking whether it is frozen', () => {
  expect(() => requireOpenChat({ ...channel, archived: true })).toThrow(ChatArchived)
  expect(() => requireOpenChat({ ...channel, type: 'runtime', archived: true })).toThrow(ChatArchived)
  expect(() => requireOpenChat({ ...channel, type: 'runtime', isOwnerRemoved: true, archived: true })).toThrow(
    ChatArchived,
  )
})

test('only what the agent wrote is agent activity: its replies and steps, not a member’s pull request card or messages', () => {
  const alice = memberId('alice')
  expect(isAgentActivity({ kind: 'agent', authorId: null })).toBe(true)
  expect(isAgentActivity({ kind: 'step', authorId: null })).toBe(true)
  expect(isAgentActivity({ kind: 'step', authorId: alice })).toBe(false)
  expect(isAgentActivity({ kind: 'member', authorId: alice })).toBe(false)
  expect(isAgentActivity({ kind: 'notice', authorId: null })).toBe(false)
})

test('quotedMessageOf accepts a member’s or the agent’s live message of the same chat, a thread reply included', () => {
  expect(quotedMessageOf(chatId('chat'), messageByAlice)).toBe(messageId('message'))
  expect(quotedMessageOf(chatId('chat'), { ...messageByAlice, kind: 'agent', authorId: null })).toBe(
    messageId('message'),
  )
  expect(quotedMessageOf(chatId('chat'), { ...messageByAlice, threadRootId: messageId('root') })).toBe(
    messageId('message'),
  )
})

test.each<[string, Message | undefined, string]>([
  ['a missing message', undefined, 'chat'],
  ['a message of another chat', messageByAlice, 'chat-other'],
  ['a deleted message', { ...messageByAlice, status: 'deleted', deletedAt: editedAt }, 'chat'],
  ['an agent step', { ...messageByAlice, kind: 'step', authorId: null }, 'chat'],
  ['a notice', { ...messageByAlice, kind: 'notice', authorId: null }, 'chat'],
])('quotedMessageOf refuses %s', (_, quoted, chat) => {
  expect(() => quotedMessageOf(chatId(chat), quoted)).toThrow(InvalidQuotedMessage)
})

const memberName = (id: string) => ({ alice: 'Alice' })[id] ?? 'a member'

test('an agent message with a member behind it is from their agent; one without is the agent, the dev-loop prompt the quality gates', () => {
  expect(authorNameOf({ kind: 'member', authorId: 'alice' }, memberName)).toBe('Alice')
  expect(authorNameOf({ kind: 'agent', authorId: 'alice' }, memberName)).toBe('Agent from Alice')
  expect(authorNameOf({ kind: 'agent', authorId: null }, memberName)).toBe('Agent')
  expect(authorNameOf({ kind: 'member', authorId: 'alice', step: { type: 'dev_loop_prompt' } }, memberName)).toBe(
    'Quality gates',
  )
})
