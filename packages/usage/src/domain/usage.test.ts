import { expect, test } from 'bun:test'
import { logsPageCursor, nextLogsSince, nextSyncDelayOf, usageSync } from './usage.ts'

const at = (iso: string) => new Date(iso)
const { overlapMilliseconds, pendingHoldMilliseconds } = usageSync

test('the next read starts one overlap before the sync, never moves back, and waits for pending calls', () => {
  const syncedAt = at('2026-10-06T12:00:00Z')
  const overlapBefore = new Date(syncedAt.getTime() - overlapMilliseconds)
  expect(nextLogsSince(at('2026-10-06T11:00:00Z'), { syncedAt })).toEqual(overlapBefore)
  expect(nextLogsSince(at('2026-10-06T11:59:30Z'), { syncedAt })).toEqual(at('2026-10-06T11:59:30Z'))
  expect(nextLogsSince(at('2026-10-06T10:00:00Z'), { syncedAt, oldestPendingAt: at('2026-10-06T11:30:00Z') })).toEqual(
    at('2026-10-06T11:30:00Z'),
  )
})

test('a pending call holds the window for at most the hold, and a full page moves it only to where the page ended', () => {
  const syncedAt = at('2026-10-06T12:00:00Z')
  const longPending = { syncedAt, oldestPendingAt: at('2026-10-06T09:00:00Z') }
  expect(nextLogsSince(at('2026-10-06T08:00:00Z'), longPending)).toEqual(
    new Date(syncedAt.getTime() - pendingHoldMilliseconds),
  )
  expect(
    nextLogsSince(at('2026-09-06T12:00:00Z'), { ...longPending, nextPageFrom: at('2026-09-07T00:00:00Z') }),
  ).toEqual(at('2026-09-07T00:00:00Z'))
})

test('a full page moves the page cursor to the millisecond of its last log, or past a millisecond it never leaves', () => {
  const pageFrom = at('2026-10-06T12:00:00.000Z')
  expect(logsPageCursor(pageFrom, undefined)).toEqual({})
  expect(logsPageCursor(pageFrom, at('2026-10-06T12:00:00.250Z'))).toEqual({
    nextPageFrom: at('2026-10-06T12:00:00.250Z'),
  })
  expect(logsPageCursor(pageFrom, at('2026-10-06T12:00:00.000Z'))).toEqual({
    nextPageFrom: at('2026-10-06T12:00:00.001Z'),
    readWholeMillisecond: true,
  })
})

test('the next sync waits the idle interval only after a run that read no call, holds none pending and saw no turn running', () => {
  const quiet = { callsRead: 0, hasPendingCalls: false, hasRunningTurn: false }
  expect(nextSyncDelayOf(quiet)).toBe(usageSync.idleIntervalMilliseconds)
  expect(nextSyncDelayOf({ ...quiet, callsRead: 1 })).toBe(usageSync.intervalMilliseconds)
  expect(nextSyncDelayOf({ ...quiet, hasPendingCalls: true })).toBe(usageSync.intervalMilliseconds)
  expect(nextSyncDelayOf({ ...quiet, hasRunningTurn: true })).toBe(usageSync.intervalMilliseconds)
})
