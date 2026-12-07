import { expect, test } from 'bun:test'
import { afterFailedAppFile } from './app-update.ts'

const now = 1_000_000

test.each([
  [true, undefined, 'reload'],
  [true, now - 30_000, 'reload'],
  [true, now - 29_999, 'tell_to_reload'],
  [true, now - 1_000, 'tell_to_reload'],
  [false, undefined, 'leave_to_offline_handling'],
  [false, now - 1_000, 'leave_to_offline_handling'],
] as const)('online %p, last reload at %p: %p', (isOnline, lastReloadAt, expected) => {
  expect(afterFailedAppFile({ isOnline, lastReloadAt, now })).toBe(expected)
})
