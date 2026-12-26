import { UpgradeRefused, UpgraderUnreachable } from './errors.ts'
import type { UpgradeRequest } from './upgrade-requests.ts'
import { isStartedSince } from './upgrade-status.ts'
import type { UpgradeObservation, Upgrader, UpgradeStatus } from './upgrader.ts'

const startTimeoutMilliseconds = 60_000
const statusTimeoutMilliseconds = 5000

export const composeUnseenRunMessage =
  'The upgrade did not start or did not finish: docker logs <deployment>-upgrade on the machine says why'

export const updaterObservationOf = (
  request: UpgradeRequest | undefined,
  { isAvailable, upgrade }: { isAvailable: boolean; upgrade: UpgradeStatus | null },
): UpgradeObservation => ({
  isAvailable,
  isRunning: upgrade?.state === 'running',
  runSinceRequest:
    request && upgrade && isStartedSince(request, upgrade.at)
      ? { state: upgrade.state, at: upgrade.at, ...(upgrade.message && { message: upgrade.message }) }
      : null,
  lastUpgrade: upgrade,
  unseenRunMessage: composeUnseenRunMessage,
})

export const createComposeUpgrader = ({ url, token }: { url: string; token: string }): Upgrader => {
  const asked = async <Answer>(path: string, init: RequestInit, timeoutMilliseconds: number) => {
    try {
      const response = await fetch(new URL(path, url), {
        ...init,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(timeoutMilliseconds),
      })
      return { status: response.status, body: (await response.json().catch(() => ({}))) as Answer }
    } catch {
      throw new UpgraderUnreachable()
    }
  }
  return {
    kind: 'compose',
    observe: async (request) => {
      const { status, body } = await asked<{ isAvailable?: boolean; upgrade?: UpgradeStatus | null }>(
        '/status',
        {},
        statusTimeoutMilliseconds,
      )
      if (status !== 200) throw new UpgraderUnreachable()
      return updaterObservationOf(request, { isAvailable: body.isAvailable === true, upgrade: body.upgrade ?? null })
    },
    start: async (version) => {
      const { status, body } = await asked<{ message?: string }>(
        '/upgrade',
        { method: 'POST', body: JSON.stringify({ version }) },
        startTimeoutMilliseconds,
      )
      if (status !== 202) throw new UpgradeRefused(body.message ?? `The updater answered ${status}`)
    },
  }
}
