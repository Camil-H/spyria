import type { ServerTransaction } from '@rocicorp/zero'
import type { Job } from '@spyria/db/zero-queries'
import type { WorkspaceId } from '@spyria/kernel'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import type { WorkspaceHosts } from '../contracts/workspace-hosts.ts'
import { billingJobTypes } from '../domain/jobs.ts'
import { createPostgresBillingTransactor } from '../integrations/postgres-billing-ledger.ts'
import { cancelDeletedWorkspaceSubscription } from '../operations/cancel-deleted-workspace-subscription.ts'
import { enforceGraceDeadline } from '../operations/enforce-grace-deadline.ts'
import { keepRuntimeOffer, reportRuntimeUsage, startUsageSubscription } from '../operations/runtime-usage.ts'
import { sendNextSeatPurchase } from '../operations/send-seat-purchases.ts'
import { removeKeptHosts, stopStarterHosts } from '../operations/settle-starter-hosts.ts'

type BillingJob = Pick<Job, 'workspaceId' | 'transact'>
type ProviderWork = (
  dependencies: { tx: ServerTransaction; provider: BillingProvider },
  job: BillingJob,
) => Promise<unknown>
type HostsOf = (tx: ServerTransaction, workspace: WorkspaceId) => WorkspaceHosts

export const createBillingJobs = ({ provider, hostsOf }: { provider?: BillingProvider; hostsOf: HostsOf }) => {
  const withProvider = (work: ProviderWork) => async (job: BillingJob) => {
    if (provider) await job.transact((tx) => work({ tx, provider }, job))
  }
  const transactorIn = (tx: ServerTransaction, workspace: WorkspaceId) => createPostgresBillingTransactor(tx, workspace)
  const sweptWork: ProviderWork[] = [
    ({ tx, provider }, { workspaceId }) =>
      enforceGraceDeadline({ transactor: transactorIn(tx, workspaceId), provider }, { now: new Date() }),
    ({ tx, provider }, { workspaceId }) => keepRuntimeOffer({ transactor: transactorIn(tx, workspaceId), provider }),
    ({ tx, provider }, { workspaceId }) =>
      startUsageSubscription({ transactor: transactorIn(tx, workspaceId), provider }),
    ({ tx, provider }, { workspaceId }) =>
      reportRuntimeUsage({ transactor: transactorIn(tx, workspaceId), provider }, { now: new Date() }),
  ]
  const sendSeatPurchases = async (job: BillingJob) => {
    if (!provider) return
    const sendNext = () =>
      job.transact((tx) =>
        sendNextSeatPurchase({ transactor: transactorIn(tx, job.workspaceId), provider }, { now: new Date() }),
      )
    let outcome = await sendNext()
    while (outcome === 'sent') outcome = await sendNext()
  }
  return {
    [billingJobTypes.sendSeats]: sendSeatPurchases,
    [billingJobTypes.graceDeadline]: withProvider(({ tx, provider }, { workspaceId }) =>
      enforceGraceDeadline({ transactor: transactorIn(tx, workspaceId), provider }, { now: new Date() }),
    ),
    [billingJobTypes.cancelForDeletion]: async ({ workspaceId, transact }: BillingJob) =>
      provider
        ? transact((tx) =>
            cancelDeletedWorkspaceSubscription(
              { transactor: transactorIn(tx, workspaceId), provider },
              { now: new Date() },
            ),
          )
        : undefined,
    [billingJobTypes.usageSubscription]: withProvider(({ tx, provider }, { workspaceId }) =>
      startUsageSubscription({ transactor: transactorIn(tx, workspaceId), provider }),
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
        await sendSeatPurchases(job)
        for (const work of sweptWork) await withProvider(work)(job)
      } finally {
        await job.transact((tx) =>
          createPostgresBillingTransactor(tx, job.workspaceId).run((ledger) => ledger.sweepLater()),
        )
      }
    },
  }
}
