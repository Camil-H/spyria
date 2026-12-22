import type { BillingLedger } from '../contracts/billing-ledger.ts'
import { isPaidTeam, type PlanBilling, withUsageSubscriptionEnded } from '../domain/plan-billing.ts'
import { hasSettledLastInvoice, type ProviderSubscription, subscriptionStatusOf } from '../domain/subscription.ts'

const applyEndedUsageSubscription = async (
  ledger: BillingLedger,
  plan: PlanBilling,
  subscription: ProviderSubscription,
) => {
  const isSettled = hasSettledLastInvoice(subscription)
  await ledger.savePlan({ ...plan, isUsageSubscriptionPastDue: !isSettled })
  if (isSettled && isPaidTeam(plan)) await ledger.startUsageSubscriptionLater()
  return 'applied' as const
}

export const applyUsageSubscription = async (ledger: BillingLedger, subscription: ProviderSubscription, now: Date) => {
  const plan = await ledger.lockPlan()
  if (!plan) return 'ignored' as const
  const isCurrent = plan.usageSubscriptionId === subscription.id
  const isLastEnded = plan.usageSubscriptionId === null && plan.endedUsageSubscriptionId === subscription.id
  if (!isCurrent && !isLastEnded) return 'ignored' as const
  if (subscription.latestInvoice) await ledger.saveInvoice(subscription.latestInvoice, now)
  if (!isCurrent) return applyEndedUsageSubscription(ledger, plan, subscription)
  const status = subscriptionStatusOf(subscription.providerStatus)
  if (status !== 'canceled') {
    await ledger.savePlan({ ...plan, isUsageSubscriptionPastDue: status === 'past_due' })
    return 'applied' as const
  }
  const isLeftUnpaid = plan.isUsageSubscriptionPastDue || !hasSettledLastInvoice(subscription)
  await ledger.savePlan({ ...withUsageSubscriptionEnded(plan), isUsageSubscriptionPastDue: isLeftUnpaid })
  if (isPaidTeam(plan) && !isLeftUnpaid) await ledger.startUsageSubscriptionLater()
  return 'applied' as const
}
