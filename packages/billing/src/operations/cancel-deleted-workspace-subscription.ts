import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'

export const cancelSubscriptionLater = ({ transactor }: { transactor: BillingTransactor }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (plan && hasLiveSubscription(plan)) await ledger.cancelSubscriptionLater()
  })

export const cancelDeletedWorkspaceSubscription = ({
  transactor,
  provider,
}: {
  transactor: BillingTransactor
  provider: BillingProvider
}) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (plan?.subscriptionId && hasLiveSubscription(plan))
      await provider.cancelSubscription({ subscriptionId: plan.subscriptionId, refund: false })
  })
