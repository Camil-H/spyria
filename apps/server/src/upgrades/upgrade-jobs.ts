import type { Database } from '@spyria/db/postgres'
import { UpgradeRefused, UpgraderUnreachable } from './errors.ts'
import {
  latestUpgradeRequestOf,
  markUpgradeRequestRefused,
  markUpgradeRequestSent,
  type UpgradeRequest,
  upgradeJobType,
  upgradeRequestOf,
} from './upgrade-requests.ts'
import { isHandOverLate, notHandedOverMessage, upgradeRunningMessage } from './upgrade-status.ts'
import type { Upgrader } from './upgrader.ts'

type UpgradeJobRun = { payload: unknown; isLastAttempt: boolean }

const isFinalRefusal = (error: unknown) => error instanceof UpgradeRefused || error instanceof UpgraderUnreachable

const handOver = async (upgrader: Upgrader, request: UpgradeRequest) => {
  const observation = await upgrader.observe(request)
  if (observation.runSinceRequest) return 'sent'
  if (isHandOverLate(request, Date.now())) return 'late'
  if (observation.isRunning) throw new UpgradeRefused(upgradeRunningMessage)
  await upgrader.start(request.version)
  return 'sent'
}

export const createUpgradeJobs = (database: Database, upgrader: Upgrader) => ({
  [upgradeJobType]: async ({ payload, isLastAttempt }: UpgradeJobRun) => {
    const requestId = String((payload as { requestId?: unknown } | null)?.requestId ?? '')
    const request = await upgradeRequestOf(database.$client, requestId)
    if (request?.outcome !== 'queued') return
    if ((await latestUpgradeRequestOf(database.$client))?.id !== request.id) return
    try {
      if ((await handOver(upgrader, request)) === 'sent') await markUpgradeRequestSent(database.$client, request.id)
      else await markUpgradeRequestRefused(database.$client, request.id, notHandedOverMessage)
    } catch (error) {
      const isRefused = isFinalRefusal(error)
      if (isRefused || isLastAttempt)
        await markUpgradeRequestRefused(
          database.$client,
          request.id,
          isRefused ? (error as Error).message : notHandedOverMessage,
        )
      if (!isRefused) throw error
    }
  },
})
