import type { BillingLedger } from '../contracts/billing-ledger.ts'
import { isPaidTeam } from '../domain/plan-billing.ts'
import { type ProviderSubscription, subscriptionStatusOf } from '../domain/subscription.ts'

export const applyUsageSubscription = async (ledger: BillingLedger, subscription: ProviderSubscription, now: Date) => {
  const plan = await ledger.lockPlan()
  if (!plan || plan.usageSubscriptionId !== subscription.id) return 'ignored' as const
  const status = subscriptionStatusOf(subscription.providerStatus)
  if (subscription.latestInvoice) await ledger.saveInvoice(subscription.latestInvoice, now)
  if (status !== 'canceled') {
    await ledger.savePlan({ ...plan, isUsageSubscriptionPastDue: status === 'past_due' })
    return 'applied' as const
  }
  await ledger.savePlan({ ...plan, usageSubscriptionId: null, isUsageSubscriptionPastDue: false })
  if (isPaidTeam(plan)) await ledger.startUsageSubscriptionLater()
  return 'applied' as const
}
