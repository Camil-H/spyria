import { lstatSync, rmSync } from 'node:fs'
import { join } from 'node:path'

// Claude Code never reclaims a refresh lock whose holder died mid-refresh, so every later refresh fails
// (anthropics/claude-code#95236). Its holder touches the lock every 5 s and treats 60 s untouched as stale.
const abandonedAfterMilliseconds = 60_000

export const refreshLockOf = (homeDirectory: string) => join(homeDirectory, '.claude', '.oauth_refresh.lock')

export const removeAbandonedRefreshLock = (homeDirectory: string, now = Date.now()) => {
  const lock = refreshLockOf(homeDirectory)
  const touchedAt = lstatSync(lock, { throwIfNoEntry: false })?.mtimeMs
  if (touchedAt === undefined || Math.abs(now - touchedAt) < abandonedAfterMilliseconds) return false
  rmSync(lock, { recursive: true, force: true })
  rmSync(`${lock}.owner`, { force: true })
  return true
}
