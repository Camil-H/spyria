import type { ExpiringHistoryTransactor } from '../contracts/history.ts'
import { type ExpiredHistory, historyBatchSize, nextHistoryRunAt } from '../domain/history.ts'

type Dependencies = { transactor: ExpiringHistoryTransactor }

const isAnythingExpired = (expired: ExpiredHistory) => expired.messages > 0 || expired.agentEvents > 0

export const expireHistory = async (
  { transactor }: Dependencies,
  { batchSize = historyBatchSize, now = Date.now() }: { batchSize?: number; now?: number } = {},
) => {
  await transactor.run((history) => history.keepHistoryAfterBillingChange())
  let count = 0
  do count = await transactor.run((history) => history.markHiddenHistory(batchSize))
  while (count === batchSize)
  const before = await transactor.run((history) => history.deletionCutoff())
  const expired = { messages: 0, attachments: 0, agentEvents: 0 }
  if (before) {
    do {
      const batch = await transactor.run((history) => history.deleteExpiredMessages(batchSize, before))
      expired.messages += batch.messages
      expired.attachments += batch.attachments
      count = batch.messages
    } while (count === batchSize)
    do {
      count = await transactor.run((history) => history.deleteExpiredAgentEvents(batchSize, before))
      expired.agentEvents += count
    } while (count === batchSize)
  }
  await transactor.run(async (history) => {
    if (before && isAnythingExpired(expired)) await history.recordExpired({ ...expired, before })
    await history.scheduleNextRun(nextHistoryRunAt(now))
  })
  return expired
}
