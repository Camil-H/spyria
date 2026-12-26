import { expect, test } from 'bun:test'
import { chatId, workspaceId } from '@spyria/kernel'
import { alice, createMockSnapshot } from './mock-data.ts'
import type { DraftRow, Snapshot } from './schema.ts'
import {
  createQueryCache,
  grownLimitOf,
  hasChatWindowOf,
  openingSinceOf,
  pagesBridgingNewest,
  pagesLoadingEarlier,
  pagesSplittingFullRanges,
} from './useQuery.tsx'
import { chatMessagesMaximumLimit } from './zero-queries.ts'

const runs: string[] = []
const chatNamesIn = (workspaceId: string) => (snapshot: Snapshot) => {
  runs.push(workspaceId)
  return snapshot.chats.filter((chat) => chat.workspaceId === workspaceId).map((chat) => ({ name: chat.name }))
}

test('a query reruns only when the snapshot or its arguments change, and keeps equal results', () => {
  runs.length = 0
  const readQuery = createQueryCache<Snapshot>()
  const snapshot = createMockSnapshot()
  const first = readQuery(snapshot, chatNamesIn, ['workspace-acme'])
  expect(readQuery(snapshot, chatNamesIn, ['workspace-acme'])).toBe(first)
  expect(runs).toEqual(['workspace-acme'])
  const globex = readQuery(snapshot, chatNamesIn, ['workspace-globex'])
  expect(globex).not.toEqual(first)
  expect(runs).toEqual(['workspace-acme', 'workspace-globex'])
  expect(readQuery({ ...snapshot }, chatNamesIn, ['workspace-globex'])).toBe(globex)
  expect(runs).toEqual(['workspace-acme', 'workspace-globex', 'workspace-globex'])
})

test('a draft query that builds a new object on each run keeps its result while the drafts are equal', () => {
  const readQuery = createQueryCache<readonly DraftRow[]>()
  const draftTextsOf = (shownChatId: string) => (drafts: readonly DraftRow[]) => ({
    texts: drafts.filter((draft) => draft.chatId === shownChatId).map((draft) => draft.text),
  })
  const draft = {
    workspaceId: workspaceId('workspace-acme'),
    chatId: chatId('chat-research'),
    memberId: alice,
    text: 'Hi',
  }
  const drafts = [draft]
  const first = readQuery(drafts, draftTextsOf, ['chat-research'])
  expect(readQuery(drafts, draftTextsOf, ['chat-research'])).toBe(first)
  expect(readQuery([...drafts], draftTextsOf, ['chat-research'])).toBe(first)
  expect(readQuery([{ ...draft, text: 'Hello' }], draftTextsOf, ['chat-research'])).toEqual({
    texts: ['Hello'],
  })
})

test('a chat opens on the week before now, from the start of that hour so the window stays the same while switching chats', () => {
  const now = Date.parse('2026-11-10T20:42:17.123Z')
  expect(new Date(openingSinceOf(now)).toISOString()).toBe('2026-11-03T20:00:00.000Z')
  expect(openingSinceOf(Date.parse('2026-11-10T20:59:59.999Z'))).toBe(openingSinceOf(now))
})

test('a chat shows its window once zero-cache answers, while its last answered window is kept, or once it has shown one', () => {
  expect(hasChatWindowOf(undefined, false)).toBe(false)
  expect(hasChatWindowOf({ isComplete: false, rows: [] }, false)).toBe(false)
  expect(hasChatWindowOf({ isComplete: true, rows: [] }, false)).toBe(true)
  expect(hasChatWindowOf({ isComplete: false, isLastComplete: true, rows: [] }, false)).toBe(true)
  expect(hasChatWindowOf({ isComplete: false, rows: [] }, true)).toBe(true)
})

test('loading earlier messages grows the newest window by a page up to the most the server serves, then pages on before the oldest message shown, so a long chat is read back to its start', () => {
  expect(pagesLoadingEarlier([{ limit: 50 }], 50, 400)).toEqual([{ limit: 100 }])
  expect(pagesLoadingEarlier([{ limit: 50 }], 12, 400)).toEqual([{ limit: 62 }])
  const fullNewest = { limit: chatMessagesMaximumLimit }
  expect(pagesLoadingEarlier([fullNewest], chatMessagesMaximumLimit, 4000)).toEqual([
    fullNewest,
    { beforeSeq: 4000, limit: 50 },
  ])
  expect(pagesLoadingEarlier([fullNewest, { beforeSeq: 4000, limit: 50 }], 50, 3500)).toEqual([
    fullNewest,
    { beforeSeq: 4000, limit: 100 },
  ])
  const fullOlder = { beforeSeq: 4000, limit: chatMessagesMaximumLimit }
  expect(pagesLoadingEarlier([fullNewest, fullOlder], chatMessagesMaximumLimit, 2000)).toEqual([
    fullNewest,
    fullOlder,
    { beforeSeq: 2000, limit: 50 },
  ])
  expect(pagesLoadingEarlier([fullNewest, fullOlder], chatMessagesMaximumLimit, undefined)).toEqual([
    fullNewest,
    fullOlder,
  ])
})

test('when new messages push the oldest out of a full newest window, a bridge holds exactly the messages between its old and new oldest, however far apart their seqs are', () => {
  const fullNewest = { limit: chatMessagesMaximumLimit }
  const older = { beforeSeq: 3001, limit: chatMessagesMaximumLimit }
  const bridgeOf = (fromSeq: number, beforeSeq: number) => ({ fromSeq, beforeSeq, limit: chatMessagesMaximumLimit })
  expect(pagesBridgingNewest([fullNewest], 4000, 7600, undefined)).toEqual([fullNewest, bridgeOf(4000, 7600)])
  expect(pagesBridgingNewest([fullNewest, older], 3001, 3121, undefined)).toEqual([
    fullNewest,
    bridgeOf(3001, 3121),
    older,
  ])
  expect(pagesBridgingNewest([fullNewest, bridgeOf(3001, 3121), older], 3121, 9000, 120)).toEqual([
    fullNewest,
    bridgeOf(3001, 9000),
    older,
  ])
  expect(pagesBridgingNewest([fullNewest, bridgeOf(3001, 9000), older], 9000, 9100, undefined)).toEqual([
    fullNewest,
    bridgeOf(3001, 9100),
    older,
  ])
  expect(pagesBridgingNewest([fullNewest, bridgeOf(3001, 9000), older], 9000, 9100, chatMessagesMaximumLimit)).toEqual([
    fullNewest,
    bridgeOf(9000, 9100),
    bridgeOf(3001, 9000),
    older,
  ])
})

test('a range page that one burst filled past the most the server serves hands the messages it dropped to a page of their own, until no range page is full', () => {
  const fullNewest = { limit: chatMessagesMaximumLimit }
  const rangeOf = (fromSeq: number, beforeSeq: number) => ({ fromSeq, beforeSeq, limit: chatMessagesMaximumLimit })
  const older = { beforeSeq: 3001, limit: chatMessagesMaximumLimit }
  const filled = [fullNewest, rangeOf(3001, 9000), older]
  expect(
    pagesSplittingFullRanges(filled, [undefined, { rowCount: chatMessagesMaximumLimit, oldestSeq: 5200 }]),
  ).toEqual([fullNewest, rangeOf(5200, 9000), rangeOf(3001, 5200), older])
  expect(pagesSplittingFullRanges(filled, [undefined, { rowCount: 999, oldestSeq: 3001 }])).toBe(filled)
  expect(pagesSplittingFullRanges(filled, [undefined, undefined])).toBe(filled)
  const loaded = [fullNewest, older]
  expect(pagesSplittingFullRanges(loaded, [undefined, { rowCount: chatMessagesMaximumLimit, oldestSeq: 2001 }])).toBe(
    loaded,
  )

  const afterSleep = pagesBridgingNewest([fullNewest], 1001, 4001, undefined)
  const firstSplit = pagesSplittingFullRanges(afterSleep, [
    undefined,
    { rowCount: chatMessagesMaximumLimit, oldestSeq: 3001 },
  ])
  expect(firstSplit).toEqual([fullNewest, rangeOf(3001, 4001), rangeOf(1001, 3001)])
  const secondSplit = pagesSplittingFullRanges(firstSplit, [
    undefined,
    { rowCount: chatMessagesMaximumLimit, oldestSeq: 3001 },
    { rowCount: chatMessagesMaximumLimit, oldestSeq: 2001 },
  ])
  expect(secondSplit).toEqual([fullNewest, rangeOf(3001, 4001), rangeOf(2001, 3001), rangeOf(1001, 2001)])
  expect(
    pagesSplittingFullRanges(secondSplit, [
      undefined,
      { rowCount: chatMessagesMaximumLimit, oldestSeq: 3001 },
      { rowCount: chatMessagesMaximumLimit, oldestSeq: 2001 },
      { rowCount: chatMessagesMaximumLimit, oldestSeq: 1001 },
    ]),
  ).toBe(secondSplit)
})

test('loading earlier past a bridge pages on before the first seq it holds', () => {
  const fullNewest = { limit: chatMessagesMaximumLimit }
  const bridge = { fromSeq: 4000, beforeSeq: 7600, limit: chatMessagesMaximumLimit }
  expect(pagesLoadingEarlier([fullNewest, bridge], 120, 4010)).toEqual([
    fullNewest,
    bridge,
    { beforeSeq: 4000, limit: 50 },
  ])
})

test('loading earlier messages grows the window by a page, up to the most messages the server serves', () => {
  expect(grownLimitOf(50)).toBe(100)
  expect(grownLimitOf(chatMessagesMaximumLimit - 10)).toBe(chatMessagesMaximumLimit)
  expect(grownLimitOf(chatMessagesMaximumLimit)).toBe(chatMessagesMaximumLimit)
})
