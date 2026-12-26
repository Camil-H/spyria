import { UpgradeRefused } from '../upgrades/errors.ts'
import { releaseNotesUrlOf } from '../upgrades/release-check.ts'
import type { Upgrader, UpgradeStatus } from '../upgrades/upgrader.ts'

export const createFakeUpgrades = (runningVersion: string, latestVersion: string) => {
  let refusal: string | undefined
  let status: UpgradeStatus | null = null
  const upgrader: Upgrader = {
    kind: 'compose',
    status: async () => ({ isAvailable: true, upgrade: status }),
    start: async (version) => {
      if (refusal) throw new UpgradeRefused(refusal)
      status = { state: 'running', from: runningVersion, to: version, at: new Date().toISOString() }
    },
  }
  return {
    upgrader,
    releaseCheck: async () => ({
      version: latestVersion,
      notesUrl: releaseNotesUrlOf(latestVersion),
      publishedAt: '2026-12-01T00:00:00Z',
    }),
    set: (next: { refusal?: string; status?: UpgradeStatus | null }) => {
      refusal = next.refusal
      status = next.status ?? null
    },
  }
}
