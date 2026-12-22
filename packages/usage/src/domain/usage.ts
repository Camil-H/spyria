import type { ChatId, MemberId } from '@spyria/kernel'

export type UsageTotals = { tokens: number; costMicros: number; calls: number }
type MemberUsage = UsageTotals & { memberId: MemberId; name: string }
type ModelUsage = UsageTotals & { model: string; name: string }
export type ChatUsage = {
  rows: readonly MemberUsage[]
  models: readonly ModelUsage[]
  total: UsageTotals
}

export const showsChatUsage = (chat: Readonly<{ archived: boolean }>) => !chat.archived

export type ModelCall = {
  id: string
  chatId: ChatId
  prompterId: MemberId
  ownerId: MemberId | null
  model: string
  provider: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costMicros: number
  status: 'success' | 'error'
  role: string | null
  turnId: string | null
  sessionId: string | null
  calledAt: Date
}

export const usageJobTypes = { sync: 'usage.sync' } as const

export const usageSync = {
  intervalMilliseconds: 10_000,
  idleIntervalMilliseconds: 60_000,
  overlapMilliseconds: 60_000,
  retentionMilliseconds: 30 * 24 * 3_600_000,
  alertBehindMilliseconds: 3_600_000,
  pendingHoldMilliseconds: 30 * 60_000,
  pagesPerRun: 20,
}

export const nextSyncDelayOf = ({
  callsRead,
  hasPendingCalls,
  hasRunningTurn,
}: {
  callsRead: number
  hasPendingCalls: boolean
  hasRunningTurn: boolean
}) =>
  callsRead === 0 && !hasPendingCalls && !hasRunningTurn
    ? usageSync.idleIntervalMilliseconds
    : usageSync.intervalMilliseconds

const noUsage: UsageTotals = { tokens: 0, costMicros: 0, calls: 0 }

export const sumUsage = (rows: readonly UsageTotals[]): UsageTotals =>
  rows.reduce(
    (sum, row) => ({
      tokens: sum.tokens + row.tokens,
      costMicros: sum.costMicros + row.costMicros,
      calls: sum.calls + row.calls,
    }),
    noUsage,
  )

export const logsPageCursor = (pageFrom: Date, lastOfFullPage: Date | undefined) =>
  !lastOfFullPage
    ? {}
    : lastOfFullPage > pageFrom
      ? { nextPageFrom: lastOfFullPage }
      : { nextPageFrom: new Date(pageFrom.getTime() + 1), readWholeMillisecond: true }

export const nextLogsSince = (
  logsSince: Date,
  { syncedAt, oldestPendingAt, nextPageFrom }: { syncedAt: Date; oldestPendingAt?: Date; nextPageFrom?: Date },
) =>
  new Date(
    Math.max(
      logsSince.getTime(),
      Math.min(
        syncedAt.getTime() - usageSync.overlapMilliseconds,
        Math.max(oldestPendingAt?.getTime() ?? Infinity, syncedAt.getTime() - usageSync.pendingHoldMilliseconds),
        nextPageFrom?.getTime() ?? Infinity,
      ),
    ),
  )
