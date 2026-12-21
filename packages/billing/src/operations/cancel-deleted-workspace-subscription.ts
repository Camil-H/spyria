import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'
import { closeUsageSubscriptionOf, hasUsageSubscription, usageSubscriptionWaitOf } from './close-usage-subscription.ts'

export const cancelSubscriptionLater = ({ transactor }: { transactor: BillingTransactor }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (plan && (hasLiveSubscription(plan) || plan.usageSubscriptionId)) await ledger.cancelSubscriptionLater()
  })

export const cancelDeletedWorkspaceSubscription = (
  { transactor, provider }: { transactor: BillingTransactor; provider: BillingProvider },
  { now, waitsForUnsentReports }: { now: Date; waitsForUnsentReports: boolean },
) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (!plan) return undefined
    if (hasUsageSubscription(plan)) {
      const waitMilliseconds = await usageSubscriptionWaitOf(ledger, now, { waitsForUnsentReports })
      if (waitMilliseconds > 0) return { retryInMilliseconds: waitMilliseconds }
      await closeUsageSubscriptionOf({ ledger, provider }, plan)
    }
    if (plan.subscriptionId && hasLiveSubscription(plan))
      await provider.cancelSubscription({ subscriptionId: plan.subscriptionId, refund: false })
    return undefined
  })
