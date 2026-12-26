import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { createContext, type ReactNode, use, useEffect, useState, useSyncExternalStore } from 'react'
import type { DraftRow, Snapshot } from './schema.ts'
import { chatMessagesMaximumLimit } from './zero-queries.ts'
import type { ScopedQueryName, ScopedStatus, Store } from './zero-store.ts'

const isContainer = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const replaceEqualDeep = <Value,>(previous: unknown, next: Value): Value => {
  if (Object.is(previous, next) || !isContainer(previous) || !isContainer(next)) return next
  if (Array.isArray(previous) !== Array.isArray(next)) return next
  const nextKeys = Object.keys(next)
  const merged = (Array.isArray(next) ? [] : {}) as Record<string, unknown>
  for (const key of nextKeys) merged[key] = replaceEqualDeep(previous[key], next[key])
  const isUnchanged =
    nextKeys.length === Object.keys(previous).length && nextKeys.every((key) => merged[key] === previous[key])
  return (isUnchanged ? previous : merged) as Value
}

type Query<Source, Args extends readonly unknown[], Result> = (...args: Args) => (source: Source) => Result

const isSameArgs = (previous: readonly unknown[], next: readonly unknown[]) =>
  previous.length === next.length && previous.every((arg, index) => Object.is(arg, next[index]))

export const createQueryCache = <Source,>() => {
  let previous: { source: Source; query: unknown; args: readonly unknown[]; value: unknown } | undefined
  return <Args extends readonly unknown[], Result>(source: Source, query: Query<Source, Args, Result>, args: Args) => {
    if (previous?.source === source && previous.query === query && isSameArgs(previous.args, args))
      return previous.value as Result
    const next = query(...args)(source)
    const value = previous ? replaceEqualDeep(previous.value, next) : next
    previous = { source, query, args, value }
    return value
  }
}

const StoreContext = createContext<Store | null>(null)

export const StoreProvider = ({ store, children }: { store: Store; children: ReactNode }) => (
  <StoreContext value={store}>{children}</StoreContext>
)

export const useStore = () => {
  const store = use(StoreContext)
  if (!store) throw new Error('StoreProvider is missing')
  return store
}

export const useQuery = <Args extends readonly unknown[], Result>(
  query: Query<Snapshot, Args, Result>,
  ...args: Args
): Result => {
  const store = useStore()
  const [readQuery] = useState(createQueryCache<Snapshot>)
  return useSyncExternalStore(store.subscribe, () => readQuery(store.read(), query, args))
}

export const useDraftQuery = <Args extends readonly unknown[], Result>(
  query: Query<readonly DraftRow[], Args, Result>,
  ...args: Args
): Result => {
  const store = useStore()
  const [readQuery] = useState(createQueryCache<readonly DraftRow[]>)
  return useSyncExternalStore(store.subscribeDrafts, () => readQuery(store.readDrafts(), query, args))
}

export const useIsWorkspaceLoaded = (workspaceId: WorkspaceId) => {
  const store = useStore()
  return useSyncExternalStore(store.subscribe, () => store.isLoaded(workspaceId))
}

export const useIsWorkspaceConnected = (workspaceId: WorkspaceId) => {
  const store = useStore()
  return useSyncExternalStore(store.subscribe, () => store.isConnected(workspaceId))
}

export const useScoped = (
  workspaceId: WorkspaceId,
  name: ScopedQueryName,
  args: Record<string, string | number> | null,
) => {
  const store = useStore()
  const key = args && JSON.stringify(args)
  useEffect(() => (key ? store.watch(workspaceId, name, JSON.parse(key)) : undefined), [store, workspaceId, name, key])
  return useSyncExternalStore(store.subscribe, () => (args ? store.scopedStatus(workspaceId, name, args) : undefined))
}

const chatPageSize = 50
const openingHistoryMilliseconds = 7 * 24 * 60 * 60 * 1000
const hourMilliseconds = 60 * 60 * 1000
const unbounded = 0

export const openingSinceOf = (now: number) =>
  Math.floor((now - openingHistoryMilliseconds) / hourMilliseconds) * hourMilliseconds

export type ChatPage = Readonly<{ beforeSeq?: number; limit: number }>
const newestPage: ChatPage = { limit: chatPageSize }

export const grownLimitOf = (limit: number) => Math.min(limit + chatPageSize, chatMessagesMaximumLimit)

export const pagesLoadingEarlier = (
  pages: readonly ChatPage[],
  lastPageRowCount: number,
  lastPageOldestSeq: number | undefined,
): readonly ChatPage[] => {
  const lastPage = pages.at(-1) ?? newestPage
  if (pages.length === 1 && lastPageRowCount < chatMessagesMaximumLimit)
    return [{ limit: grownLimitOf(lastPageRowCount) }]
  if (lastPage.limit < chatMessagesMaximumLimit)
    return [...pages.slice(0, -1), { ...lastPage, limit: grownLimitOf(lastPage.limit) }]
  return lastPageOldestSeq === undefined ? pages : [...pages, { beforeSeq: lastPageOldestSeq, limit: chatPageSize }]
}

const pagesCoveringSeqs = (fromSeq: number, beforeSeq: number): readonly ChatPage[] =>
  Array.from({ length: Math.max(0, Math.ceil((beforeSeq - fromSeq) / chatMessagesMaximumLimit)) }, (_, index) => {
    const pageBeforeSeq = beforeSeq - index * chatMessagesMaximumLimit
    return { beforeSeq: pageBeforeSeq, limit: Math.min(chatMessagesMaximumLimit, pageBeforeSeq - fromSeq) }
  })

export const pagesBridgingNewest = (
  pages: readonly ChatPage[],
  previousOldestSeq: number,
  newestOldestSeq: number,
): readonly ChatPage[] => {
  const [newest = newestPage, next, ...older] = pages
  const reachedSeq = next?.beforeSeq ?? previousOldestSeq
  const nextLimit = next ? next.limit + Math.max(0, newestOldestSeq - reachedSeq) : Number.POSITIVE_INFINITY
  return next && nextLimit <= chatMessagesMaximumLimit
    ? [newest, { beforeSeq: newestOldestSeq, limit: nextLimit }, ...older]
    : [newest, ...pagesCoveringSeqs(reachedSeq, newestOldestSeq), ...(next ? [next] : []), ...older]
}
const oldestSeqOf = (roots: readonly object[]) => Math.min(...roots.map((root) => (root as { seq: number }).seq))

export const hasChatWindowOf = (roots: ScopedStatus | undefined, hasShownWindow: boolean) =>
  roots?.isComplete === true || roots?.isLastComplete === true || hasShownWindow

const useWatchedScoped = (
  workspaceId: WorkspaceId,
  name: ScopedQueryName,
  argsList: readonly Record<string, string | number>[],
) => {
  const store = useStore()
  const key = JSON.stringify(argsList)
  useEffect(() => {
    const stops = (JSON.parse(key) as Record<string, string | number>[]).map((args) =>
      store.watch(workspaceId, name, args),
    )
    return () => {
      for (const stop of stops) stop()
    }
  }, [store, workspaceId, name, key])
}

export const useChatMessages = (workspaceId: WorkspaceId, chatId: ChatId) => {
  const [shown, setShown] = useState(() => ({
    chatId,
    pages: [newestPage] as readonly ChatPage[],
    since: openingSinceOf(Date.now()),
    oldestSeq: Number.POSITIVE_INFINITY,
  }))
  const isShownChat = shown.chatId === chatId
  const pages = isShownChat ? shown.pages : [newestPage]
  const since = isShownChat ? shown.since : openingSinceOf(Date.now())
  const argsOf = (page: ChatPage) => ({
    chatId,
    limit: page.limit,
    since,
    ...(page.beforeSeq !== undefined && { beforeSeq: page.beforeSeq }),
  })
  const [newest = newestPage] = pages
  const lastPage = pages.at(-1) ?? newestPage
  const hasOlderPages = pages.length > 1
  const roots = useScoped(workspaceId, 'chatMessages', argsOf(newest))
  const lastPageRoots = useScoped(workspaceId, 'chatMessages', hasOlderPages ? argsOf(lastPage) : null)
  useWatchedScoped(workspaceId, 'chatMessages', pages.slice(1, -1).map(argsOf))
  const earlierRoot = useScoped(workspaceId, 'chatEarlierRoot', since === unbounded ? null : { chatId, before: since })
  useScoped(workspaceId, 'chatPinnedSteps', { chatId })
  const rowCount = roots?.rows.length ?? 0
  const lastStatus = hasOlderPages ? lastPageRoots : roots
  const lastPageRowCount = lastStatus?.rows.length ?? 0
  const hasEarlier = lastPageRowCount === lastPage.limit || (since !== unbounded && (earlierRoot?.rows.length ?? 0) > 0)
  const isComplete =
    roots?.isComplete === true &&
    (!hasOlderPages || lastPageRoots?.isComplete === true) &&
    (since === unbounded || earlierRoot?.isComplete === true)
  const oldestSeq = roots?.isComplete && rowCount > 0 ? oldestSeqOf(roots.rows) : undefined
  const lastPageOldestSeq = lastStatus?.isComplete && lastPageRowCount > 0 ? oldestSeqOf(lastStatus.rows) : undefined
  const hasWindow = hasChatWindowOf(roots, isShownChat && shown.oldestSeq !== Number.POSITIVE_INFINITY)
  const loadEarlier = () =>
    setShown({
      ...shown,
      chatId,
      since: unbounded,
      pages: pagesLoadingEarlier(pages, lastPageRowCount, lastPageOldestSeq),
    })
  const shownAfterNewestMoved = (newestOldestSeq: number) =>
    newest.limit < chatMessagesMaximumLimit
      ? { ...shown, pages: [{ ...newest, limit: grownLimitOf(newest.limit) }, ...pages.slice(1)] }
      : { ...shown, oldestSeq: newestOldestSeq, pages: pagesBridgingNewest(pages, shown.oldestSeq, newestOldestSeq) }
  if (!isShownChat) setShown({ chatId, pages, since, oldestSeq: Number.POSITIVE_INFINITY })
  else if (isComplete && rowCount === 0 && hasEarlier) loadEarlier()
  else if (oldestSeq !== undefined && oldestSeq !== shown.oldestSeq)
    setShown(
      rowCount === newest.limit && oldestSeq > shown.oldestSeq
        ? shownAfterNewestMoved(oldestSeq)
        : { ...shown, oldestSeq },
    )
  return {
    isComplete,
    hasWindow,
    hasEarlier,
    loadEarlier,
  }
}
