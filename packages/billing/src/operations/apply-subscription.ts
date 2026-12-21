import type { BillingLedger } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { projectionOf } from '../domain/plan-billing.ts'
import { keptHostsDays } from '../domain/plans.ts'
import type { ProviderSubscription } from '../domain/subscription.ts'

const dayMilliseconds = 24 * 60 * 60 * 1000

export const applySubscription = async (
  ledger: BillingLedger,
  provider: BillingProvider,
  subscription: ProviderSubscription,
  now: Date,
) => {
  const current = await ledger.lockPlan()
  if (!current) return 'ignored' as const
  const projection = projectionOf(current, subscription, now)
  if (projection.kind === 'ignored') return 'ignored' as const
  if (projection.kind === 'duplicate') {
    await provider.cancelSubscription({ subscriptionId: subscription.id, refund: true })
    return 'duplicate_canceled' as const
  }
  await ledger.savePlan(projection.plan)
  if (subscription.latestInvoice) await ledger.saveInvoice(subscription.latestInvoice, now)
  if (subscription.trialEndsAt && subscription.trialAddress) await ledger.claimTrial(subscription.trialAddress, now)
  if (projection.graceStarted && projection.plan.graceEndsAt) await ledger.checkGraceAt(projection.plan.graceEndsAt)
  if (projection.fellToStarter) {
    await ledger.endExternalGuestAccess(now)
    await ledger.stopHostsLater()
    await ledger.removeKeptHostsAt(new Date(now.getTime() + keptHostsDays * dayMilliseconds))
  }
  return 'applied' as const
}
