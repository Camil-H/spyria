import type { Database } from '@spyria/db/postgres'
import { UpgradeRefused, UpgraderUnreachable } from './errors.ts'
import {
  isHandOverOver,
  latestUpgradeRequestOf,
  markUpgradeRequestRefused,
  markUpgradeRequestSent,
  notTakenMessage,
  upgradeJobType,
  upgradeRequestOf,
} from './upgrade-requests.ts'
import type { Upgrader } from './upgrader.ts'

type UpgradeJobRun = { payload: unknown; isLastAttempt: boolean }

const isFinalRefusal = (error: unknown) => error instanceof UpgradeRefused || error instanceof UpgraderUnreachable

export const createUpgradeJobs = (database: Database, upgrader: Upgrader) => ({
  [upgradeJobType]: async ({ payload, isLastAttempt }: UpgradeJobRun) => {
    const requestId = String((payload as { requestId?: unknown } | null)?.requestId ?? '')
    const request = await upgradeRequestOf(database.$client, requestId)
    if (request?.outcome !== 'queued') return
    if ((await latestUpgradeRequestOf(database.$client))?.id !== request.id) return
    try {
      const handOver = await upgrader.start(request.version, request, { isLate: isHandOverOver(request, Date.now()) })
      if (handOver === 'sent') await markUpgradeRequestSent(database.$client, request.id)
      else await markUpgradeRequestRefused(database.$client, request.id, notTakenMessage)
    } catch (error) {
      const isRefused = isFinalRefusal(error)
      if (isRefused || isLastAttempt)
        await markUpgradeRequestRefused(
          database.$client,
          request.id,
          isRefused ? (error as Error).message : notTakenMessage,
        )
      if (!isRefused) throw error
    }
  },
})
