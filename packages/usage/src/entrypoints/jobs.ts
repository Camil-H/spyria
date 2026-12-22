import type { Job, Transact } from '@spyria/db/zero-queries'
import { log, type WorkspaceId } from '@spyria/kernel'
import type { GatewayUsageLogs } from '../contracts/usage-sync.ts'
import { auditJobTypes } from '../domain/audit.ts'
import { nextSyncDelayOf, usageJobTypes, usageSync } from '../domain/usage.ts'
import { createPostgresAuditTransactor } from '../integrations/postgres-audit-log.ts'
import { createPostgresBudgetTransactor } from '../integrations/postgres-budgets.ts'
import { createPostgresUsageLedger } from '../integrations/postgres-usage-ledger.ts'
import { sweepAuditRecords } from '../operations/audit-log.ts'
import { recordBudgetAlerts } from '../operations/budgets.ts'
import { syncUsage } from '../operations/sync-usage.ts'

type UsageJob = Pick<Job, 'workspaceId' | 'transact'>

export const syncUsageNow = async (logs: GatewayUsageLogs, { workspaceId, transact }: UsageJob) => {
  const run = await syncUsage({ logs, ledger: createPostgresUsageLedger(transact) }, { workspaceId, now: new Date() })
  await recordBudgetAlerts({ transactor: createPostgresBudgetTransactor(transact, workspaceId) }, { now: new Date() })
  if (run.behindMilliseconds > usageSync.alertBehindMilliseconds)
    log.error({
      event: 'usage.sync_behind',
      body: 'Usage is behind the gateway logs',
      attributes: { 'workspace.id': workspaceId, 'usage.behind_minutes': Math.round(run.behindMilliseconds / 60_000) },
    })
  return run
}

export const createUsageJobs = (logs: GatewayUsageLogs) => ({
  [usageJobTypes.sync]: async (job: UsageJob) => {
    const ledger = createPostgresUsageLedger(job.transact)
    let nextSyncDelay = usageSync.intervalMilliseconds
    try {
      const run = await syncUsageNow(logs, job)
      nextSyncDelay = nextSyncDelayOf({ ...run, hasRunningTurn: await ledger.hasRunningTurn(job.workspaceId) })
    } catch (error) {
      log.error({
        event: 'usage.sync_failed',
        body: 'The usage sync failed',
        attributes: { 'workspace.id': job.workspaceId },
        error,
      })
    } finally {
      await ledger.scheduleNextSync(job.workspaceId, nextSyncDelay)
    }
  },
})

export const createUsageSyncWaker = (transact: Transact) => (workspaceId: WorkspaceId) =>
  createPostgresUsageLedger(transact).bringNextSyncWithin(workspaceId, usageSync.intervalMilliseconds)

export const auditJobs = {
  [auditJobTypes.sweep]: ({ workspaceId, transact }: UsageJob) =>
    sweepAuditRecords({ transactor: createPostgresAuditTransactor(transact, workspaceId) }),
}
