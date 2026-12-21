import type { ServerTransaction } from '@rocicorp/zero'
import type { Job } from '@spyria/db/zero-queries'
import type { WorkspaceId } from '@spyria/kernel'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import type { WorkspaceHosts } from '../contracts/workspace-hosts.ts'
import { billingJobTypes } from '../domain/jobs.ts'
import { createPostgresBillingTransactor } from '../integrations/postgres-billing-ledger.ts'
import { enforceGraceDeadline } from '../operations/enforce-grace-deadline.ts'
import { sendSeatPurchases } from '../operations/send-seat-purchases.ts'
import { removeKeptHosts, stopStarterHosts } from '../operations/settle-starter-hosts.ts'

type BillingJob = Pick<Job, 'workspaceId' | 'transact'>
type HostsOf = (tx: ServerTransaction, workspace: WorkspaceId) => WorkspaceHosts

export const createBillingJobs = ({ provider, hostsOf }: { provider?: BillingProvider; hostsOf: HostsOf }) => {
  const withProvider =
    (work: (dependencies: { tx: ServerTransaction; provider: BillingProvider }, job: BillingJob) => Promise<unknown>) =>
    async (job: BillingJob) => {
      if (provider) await job.transact((tx) => work({ tx, provider }, job))
    }
  const transactorIn = (tx: ServerTransaction, workspace: WorkspaceId) => createPostgresBillingTransactor(tx, workspace)
  return {
    [billingJobTypes.sendSeats]: withProvider(({ tx, provider }, { workspaceId }) =>
      sendSeatPurchases({ transactor: transactorIn(tx, workspaceId), provider }, { now: new Date() }),
    ),
    [billingJobTypes.graceDeadline]: withProvider(({ tx, provider }, { workspaceId }) =>
      enforceGraceDeadline({ transactor: transactorIn(tx, workspaceId), provider }, { now: new Date() }),
    ),
    [billingJobTypes.stopHosts]: ({ workspaceId, transact }: BillingJob) =>
      transact((tx) =>
        stopStarterHosts({ transactor: transactorIn(tx, workspaceId), hosts: hostsOf(tx, workspaceId) }),
      ),
    [billingJobTypes.removeKeptHosts]: ({ workspaceId, transact }: BillingJob) =>
      transact((tx) =>
        removeKeptHosts(
          { transactor: transactorIn(tx, workspaceId), hosts: hostsOf(tx, workspaceId) },
          { now: new Date() },
        ),
      ),
    [billingJobTypes.sweep]: async (job: BillingJob) => {
      try {
        await withProvider(async ({ tx, provider }, { workspaceId }) => {
          await sendSeatPurchases({ transactor: transactorIn(tx, workspaceId), provider }, { now: new Date() })
          await enforceGraceDeadline({ transactor: transactorIn(tx, workspaceId), provider }, { now: new Date() })
        })(job)
      } finally {
        await job.transact((tx) =>
          createPostgresBillingTransactor(tx, job.workspaceId).run((ledger) => ledger.sweepLater()),
        )
      }
    },
  }
}
