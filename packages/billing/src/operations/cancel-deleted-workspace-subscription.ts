import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'
import { reportUsageAndCloseForErasure } from './runtime-usage.ts'

export const cancelSubscriptionLater = ({ transactor }: { transactor: BillingTransactor }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (plan && (hasLiveSubscription(plan) || plan.usageSubscriptionId)) await ledger.cancelSubscriptionLater()
  })

export const cancelDeletedWorkspaceSubscription = (
  { transactor, provider }: { transactor: BillingTransactor; provider: BillingProvider },
  { now }: { now: Date },
) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (!plan) return undefined
    const { usageSubscriptionId } = plan
    if (usageSubscriptionId) {
      const retry = await reportUsageAndCloseForErasure({ ledger, provider }, { ...plan, usageSubscriptionId }, now)
      if (retry) return retry
    }
    if (plan.subscriptionId && hasLiveSubscription(plan))
      await provider.cancelSubscription({ subscriptionId: plan.subscriptionId, refund: false })
    return undefined
  })
