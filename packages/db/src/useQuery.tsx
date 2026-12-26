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

export const grownLimitOf = (limit: number) => Math.min(limit + chatPageSize, chatMessagesMaximumLimit)

const oldestSeqOf = (roots: readonly object[]) => Math.min(...roots.map((root) => (root as { seq: number }).seq))

export const hasChatWindowOf = (roots: ScopedStatus | undefined, hasShownWindow: boolean) =>
  roots?.isComplete === true || roots?.isLastComplete === true || hasShownWindow

export const useChatMessages = (workspaceId: WorkspaceId, chatId: ChatId) => {
  const [shown, setShown] = useState(() => ({
    chatId,
    limit: chatPageSize,
    since: openingSinceOf(Date.now()),
    oldestSeq: Number.POSITIVE_INFINITY,
  }))
  const isShownChat = shown.chatId === chatId
  const limit = isShownChat ? shown.limit : chatPageSize
  const since = isShownChat ? shown.since : openingSinceOf(Date.now())
  const roots = useScoped(workspaceId, 'chatMessages', { chatId, limit, since })
  const earlierRoot = useScoped(workspaceId, 'chatEarlierRoot', since === unbounded ? null : { chatId, before: since })
  useScoped(workspaceId, 'chatPinnedSteps', { chatId })
  const rowCount = roots?.rows.length ?? 0
  const canGrow = limit < chatMessagesMaximumLimit
  const hasEarlier = (rowCount === limit && canGrow) || (since !== unbounded && (earlierRoot?.rows.length ?? 0) > 0)
  const isComplete = roots?.isComplete === true && (since === unbounded || earlierRoot?.isComplete === true)
  const oldestSeq = roots?.isComplete && rowCount > 0 ? oldestSeqOf(roots.rows) : undefined
  const hasWindow = hasChatWindowOf(roots, isShownChat && shown.oldestSeq !== Number.POSITIVE_INFINITY)
  const loadEarlier = () => setShown({ ...shown, chatId, since: unbounded, limit: grownLimitOf(rowCount) })
  if (!isShownChat) setShown({ chatId, limit, since, oldestSeq: Number.POSITIVE_INFINITY })
  else if (isComplete && rowCount === 0 && hasEarlier) loadEarlier()
  else if (oldestSeq !== undefined && oldestSeq !== shown.oldestSeq)
    setShown(
      rowCount === limit && oldestSeq > shown.oldestSeq && canGrow
        ? { ...shown, limit: grownLimitOf(limit) }
        : { ...shown, oldestSeq },
    )
  return {
    isComplete,
    hasWindow,
    hasEarlier,
    loadEarlier,
  }
}
