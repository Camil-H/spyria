import type { ExpiringHistoryTransactor } from '../contracts/history.ts'
import { type ExpiredHistory, historyBatchSize, historyRunIntervalMilliseconds } from '../domain/history.ts'

type Dependencies = { transactor: ExpiringHistoryTransactor }

const isAnythingExpired = (expired: ExpiredHistory) => expired.messages > 0 || expired.agentEvents > 0

export const expireHistory = async ({ transactor }: Dependencies, batchSize = historyBatchSize) => {
  await transactor.run((history) => history.keepHistoryAfterBillingChange())
  const expired = { messages: 0, attachments: 0, agentEvents: 0 }
  let before: Date | null = null
  let deletedCount = 0
  do {
    const batch = await transactor.run((history) => history.deleteExpiredMessages(batchSize))
    before = batch.before
    expired.messages += batch.messages
    expired.attachments += batch.attachments
    deletedCount = batch.messages
  } while (deletedCount === batchSize)
  do {
    deletedCount = await transactor.run((history) => history.deleteExpiredAgentEvents(batchSize))
    expired.agentEvents += deletedCount
  } while (deletedCount === batchSize)
  await transactor.run(async (history) => {
    if (before && isAnythingExpired(expired)) await history.recordExpired({ ...expired, before })
    await history.scheduleNextRun(historyRunIntervalMilliseconds)
  })
  return expired
}
