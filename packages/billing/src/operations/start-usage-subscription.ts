import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { isPaidTeam, type PlanBilling, usageSubscriptionKeyOf } from '../domain/plan-billing.ts'
import { hasSettledLastInvoice } from '../domain/subscription.ts'

const isEndedUsageSubscriptionSettled = async (provider: BillingProvider, plan: PlanBilling) =>
  plan.endedUsageSubscriptionId === null ||
  hasSettledLastInvoice(await provider.subscriptionOf(plan.endedUsageSubscriptionId))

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
    if (!isPaidTeam(plan) || plan.usageSubscriptionId) return
    if (!plan.subscriptionId || !customerId) return
    const isSettled = await isEndedUsageSubscriptionSettled(provider, plan)
    if (!isSettled) {
      if (!plan.isUsageSubscriptionPastDue) await ledger.savePlan({ ...plan, isUsageSubscriptionPastDue: true })
      return
    }
    const usageSubscriptionId = await provider.createUsageSubscription({
      workspaceId: (await ledger.workspace()).id,
      customerId,
      paymentMethodOfSubscription: plan.subscriptionId,
      idempotencyKey: usageSubscriptionKeyOf(plan, plan.subscriptionId),
    })
    await ledger.savePlan({ ...plan, usageSubscriptionId, isUsageSubscriptionPastDue: false })
  })
