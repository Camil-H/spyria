import { memberId } from '@spyria/kernel'
import type { BillingLedger } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { billingActorId } from '../domain/jobs.ts'
import { hasLiveSubscription, isLiveTeam, isPaidTeam, type PlanBilling, projectionOf } from '../domain/plan-billing.ts'
import { keptHostsDays } from '../domain/plans.ts'
import { prorationDateOf, seatTakingOf } from '../domain/seats.ts'
import type { ProviderSubscription } from '../domain/subscription.ts'

const dayMilliseconds = 24 * 60 * 60 * 1000

const withSeatsTakenDuringCheckout = async (ledger: BillingLedger, plan: PlanBilling, now: Date) => {
  if (plan.status === 'trialing' || !plan.subscriptionId || !plan.currentPeriodStart) return plan
  const taking = seatTakingOf({ seatsInUse: await ledger.countSeatsInUse(), seatsPaid: plan.seatsPaid })
  if (taking.kind === 'free') return plan
  await ledger.recordPurchase({
    id: crypto.randomUUID(),
    subscriptionId: plan.subscriptionId,
    memberId: null,
    purchasedBy: memberId(billingActorId),
    seats: taking.seats,
    seatsAfter: taking.seatsAfter,
    purchasedAt: now,
    proratedFrom: prorationDateOf(now, plan.currentPeriodStart),
  })
  return { ...plan, seatsPaid: taking.seatsAfter }
}

export const applySubscription = async (
  ledger: BillingLedger,
  provider: BillingProvider,
  subscription: ProviderSubscription,
  now: Date,
) => {
  const current = await ledger.lockPlan()
  if (!current) return 'ignored' as const
  const unsentPurchases = await ledger.unsentPurchases(subscription.id)
  const projection = projectionOf(
    current,
    subscription,
    now,
    Math.max(0, ...unsentPurchases.map(({ seatsAfter }) => seatsAfter)),
  )
  if (projection.kind === 'ignored') return 'ignored' as const
  if (projection.kind === 'duplicate') {
    await provider.cancelSubscription({ subscriptionId: subscription.id, refund: true })
    return 'duplicate_canceled' as const
  }
  const isNewTeamSubscription = current.subscriptionId !== subscription.id && hasLiveSubscription(projection.plan)
  const projected = isLiveTeam(projection.plan)
    ? { ...projection.plan, runtimeOffer: await provider.runtimeOfferOf() }
    : projection.plan
  const plan = isNewTeamSubscription ? await withSeatsTakenDuringCheckout(ledger, projected, now) : projected
  await ledger.savePlan(plan)
  if (isNewTeamSubscription) await ledger.sendSeatsLater()
  if (isPaidTeam(plan) && !plan.usageSubscriptionId) await ledger.startUsageSubscriptionLater()
  if (subscription.latestInvoice) await ledger.saveInvoice(subscription.latestInvoice, now)
  if (subscription.trialEndsAt && subscription.trialAddress) await ledger.claimTrial(subscription.trialAddress, now)
  if (projection.graceStarted && plan.graceEndsAt) await ledger.checkGraceAt(plan.graceEndsAt)
  if (projection.fellToStarter) {
    await ledger.endExternalGuestAccess(now)
    await ledger.stopHostsLater()
    await ledger.removeKeptHostsAt(new Date(now.getTime() + keptHostsDays * dayMilliseconds))
  }
  if (hasLiveSubscription(plan) && (await ledger.isBeingErased())) await ledger.cancelSubscriptionLater()
  return 'applied' as const
}
