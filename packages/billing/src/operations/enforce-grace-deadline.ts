import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { isGraceOver } from '../domain/grace.ts'
import { subscriptionStatusOf } from '../domain/subscription.ts'
import { applySubscription } from './apply-subscription.ts'

type Dependencies = { transactor: BillingTransactor; provider: BillingProvider }

export const enforceGraceDeadline = ({ transactor, provider }: Dependencies, { now }: { now: Date }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (!plan?.subscriptionId || plan.plan !== 'team' || !plan.graceEndsAt) return 'not_due' as const
    if (!isGraceOver(plan.graceEndsAt, now)) {
      await ledger.checkGraceAt(plan.graceEndsAt)
      return 'not_due' as const
    }
    const subscription = await provider.subscriptionOf(plan.subscriptionId)
    if (subscriptionStatusOf(subscription.providerStatus) !== 'past_due')
      return applySubscription(ledger, provider, subscription, now)
    await provider.cancelSubscription({ subscriptionId: subscription.id, refund: false })
    return applySubscription(ledger, provider, await provider.subscriptionOf(subscription.id), now)
  })
