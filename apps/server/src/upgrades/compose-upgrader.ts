import { UpgradeRefused, UpgraderUnreachable } from './errors.ts'
import type { Upgrader, UpgradeStatus } from './upgrader.ts'

const startTimeoutMilliseconds = 60_000
const statusTimeoutMilliseconds = 5000

export const createComposeUpgrader = ({ url, token }: { url: string; token: string }): Upgrader => {
  const asked = (path: string, init: RequestInit, timeoutMilliseconds: number) =>
    fetch(new URL(path, url), {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMilliseconds),
    }).catch(() => {
      throw new UpgraderUnreachable()
    })
  return {
    kind: 'compose',
    status: async () => {
      const response = await asked('/status', {}, statusTimeoutMilliseconds)
      if (!response.ok) throw new UpgraderUnreachable()
      const { isAvailable, upgrade } = (await response.json()) as {
        isAvailable?: boolean
        upgrade: UpgradeStatus | null
      }
      return { isAvailable: isAvailable === true, upgrade }
    },
    start: async (version, _request, { isLate }) => {
      if (isLate) return 'not sent'
      const response = await asked(
        '/upgrade',
        { method: 'POST', body: JSON.stringify({ version }) },
        startTimeoutMilliseconds,
      )
      if (response.status === 202) return 'sent'
      const body = (await response.json().catch(() => ({}))) as { message?: string }
      throw new UpgradeRefused(body.message ?? `The updater answered ${response.status}`)
    },
  }
}
