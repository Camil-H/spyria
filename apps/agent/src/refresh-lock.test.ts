import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { refreshLockOf, removeAbandonedRefreshLock } from './refresh-lock.ts'

const homes: string[] = []
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

const homeWithLockTouchedAt = (touchedAtMilliseconds: number) => {
  const home = mkdtempSync(join(tmpdir(), 'spyria-refresh-lock-'))
  homes.push(home)
  const lock = refreshLockOf(home)
  mkdirSync(lock, { recursive: true })
  writeFileSync(`${lock}.owner`, '{"pid":111}')
  writeFileSync(join(home, '.claude', '.credentials.json'), '{}')
  utimesSync(lock, touchedAtMilliseconds / 1000, touchedAtMilliseconds / 1000)
  return home
}

const now = Date.parse('2026-12-03T01:13:00Z')

test.each([
  ['untouched for over a minute, its holder is gone', now - 61_000],
  ['touched over a minute in the future, by a clock that later stepped back', now + 61_000],
])('a refresh lock %s is removed with its owner record, and the login is kept', (_, touchedAt) => {
  const home = homeWithLockTouchedAt(touchedAt)
  expect(removeAbandonedRefreshLock(home, now)).toBe(true)
  expect(existsSync(refreshLockOf(home))).toBe(false)
  expect(existsSync(`${refreshLockOf(home)}.owner`)).toBe(false)
  expect(existsSync(join(home, '.claude', '.credentials.json'))).toBe(true)
})

test('a refresh lock its holder touched within the last minute is kept, so a refresh in flight in another runtime is not broken', () => {
  const home = homeWithLockTouchedAt(now - 30_000)
  expect(removeAbandonedRefreshLock(home, now)).toBe(false)
  expect(existsSync(refreshLockOf(home))).toBe(true)
  expect(existsSync(`${refreshLockOf(home)}.owner`)).toBe(true)
})

test('with no refresh lock, nothing is removed', () => {
  const home = mkdtempSync(join(tmpdir(), 'spyria-refresh-lock-'))
  homes.push(home)
  expect(removeAbandonedRefreshLock(home, now)).toBe(false)
})
