import { expect, test } from 'bun:test'
import { acme, alice, createMockSnapshot } from '@spyria/db'
import { chatId, messageId } from '@spyria/kernel'
import { getSearchResults, type SearchHit } from './search-messages.ts'

const hitOf = (hit: Partial<SearchHit>): SearchHit => ({
  id: 'message-hit',
  kind: 'member',
  chatId: 'chat-research',
  authorId: alice,
  step: null,
  body: 'The release ships on Friday',
  createdAt: Date.parse('2026-10-01T09:00:00.000Z'),
  threadRootId: null,
  ...hit,
})

test('a search result names its chat and author, the agent a member posted through as Agent from them, the quality gates for their prompt, points a thread reply at its root, and a reply whose root is hidden at the reply itself', () => {
  const results = getSearchResults(
    acme,
    [
      hitOf({}),
      hitOf({ id: 'message-reply', threadRootId: 'message-root', kind: 'agent', authorId: null }),
      hitOf({ id: 'message-orphan-reply', threadRootId: 'message-expired', originalHidden: true }),
      hitOf({ id: 'message-agent-post', kind: 'agent' }),
      hitOf({ id: 'message-loop-prompt', step: { type: 'dev_loop_prompt' } }),
    ],
    'release',
  )(createMockSnapshot())
  expect(results).toEqual([
    {
      hitId: 'message-hit',
      messageId: messageId('message-hit'),
      chatId: chatId('chat-research'),
      chatName: 'Research',
      chatType: expect.any(String),
      authorName: 'Alice',
      createdAt: '2026-10-01T09:00:00.000Z',
      snippet: { before: 'The ', match: 'release', after: ' ships on Friday' },
    },
    expect.objectContaining({ messageId: messageId('message-root'), authorName: 'Agent' }),
    expect.objectContaining({ messageId: messageId('message-orphan-reply') }),
    expect.objectContaining({ messageId: messageId('message-agent-post'), authorName: 'Agent from Alice' }),
    expect.objectContaining({ messageId: messageId('message-loop-prompt'), authorName: 'Quality gates' }),
  ])
})

test('a hit in a chat the snapshot no longer shows, archived or unknown, is left out', () => {
  const snapshot = createMockSnapshot()
  const archived = {
    ...snapshot,
    chats: snapshot.chats.map((chat) => (chat.id === 'chat-research' ? { ...chat, archived: true } : chat)),
  }
  expect(getSearchResults(acme, [hitOf({})], 'release')(archived)).toEqual([])
  expect(getSearchResults(acme, [hitOf({ chatId: 'chat-unknown' })], 'release')(snapshot)).toEqual([])
})
