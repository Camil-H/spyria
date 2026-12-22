import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { isPaidTeam, usageSubscriptionKeyOf } from '../domain/plan-billing.ts'

export const startUsageSubscription = ({
  transactor,
  provider,
}: {
  transactor: BillingTransactor
  provider: BillingProvider
}) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    const customerId = await ledger.customerId()
    if (!isPaidTeam(plan) || plan.usageSubscriptionId || plan.isUsageSubscriptionPastDue) return
    if (!plan.subscriptionId || !customerId) return
    const usageSubscriptionId = await provider.createUsageSubscription({
      workspaceId: (await ledger.workspace()).id,
      customerId,
      paymentMethodOfSubscription: plan.subscriptionId,
      idempotencyKey: usageSubscriptionKeyOf(plan, plan.subscriptionId),
    })
    await ledger.savePlan({ ...plan, usageSubscriptionId })
  })
