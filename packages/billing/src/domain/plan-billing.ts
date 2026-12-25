import { graceEndOf } from './grace.ts'
import type { WorkspacePlanName } from './plans.ts'
import type { RuntimeLimit, RuntimeOffer } from './runtime-hours.ts'
import {
  type BillingInterval,
  isAwaitingFirstPayment,
  isLiveStatus,
  type ProviderSubscription,
  type SubscriptionStatus,
  subscriptionStateOf,
} from './subscription.ts'

export type PlanBilling = Readonly<{
  plan: WorkspacePlanName
  status: SubscriptionStatus | null
  interval: BillingInterval | null
  subscriptionId: string | null
  trialEndsAt: Date | null
  currentPeriodStart: Date | null
  currentPeriodEnd: Date | null
  seatsPaid: number
  seatsAtRenewal: number | null
  graceEndsAt: Date | null
  fellToStarterAt: Date | null
  runtimeOffer: RuntimeOffer | null
  runtimeLimit: RuntimeLimit
  usageSubscriptionId: string | null
  isUsageSubscriptionPastDue: boolean
  endedUsageSubscriptionId: string | null
}>

export type Projection =
  | Readonly<{ kind: 'ignored' }>
  | Readonly<{ kind: 'duplicate' }>
  | Readonly<{ kind: 'projected'; plan: PlanBilling; fellToStarter: boolean; graceStarted: boolean }>

export const hasLiveSubscription = (plan: PlanBilling) => plan.subscriptionId !== null && isLiveStatus(plan.status)

export const isLiveTeam = (plan: PlanBilling | undefined): plan is PlanBilling =>
  plan?.plan === 'team' && hasLiveSubscription(plan)

export const withUsageSubscriptionEnded = (plan: PlanBilling): PlanBilling => ({
  ...plan,
  usageSubscriptionId: null,
  endedUsageSubscriptionId: plan.usageSubscriptionId ?? plan.endedUsageSubscriptionId,
})

export const usageSubscriptionKeyOf = (
  { endedUsageSubscriptionId }: Pick<PlanBilling, 'endedUsageSubscriptionId'>,
  teamSubscriptionId: string,
) =>
  endedUsageSubscriptionId === null
    ? `usage-subscription-${teamSubscriptionId}`
    : `usage-subscription-${teamSubscriptionId}-after-${endedUsageSubscriptionId}`

export const isPaidTeam = (plan: PlanBilling | undefined): plan is PlanBilling =>
  isLiveTeam(plan) && plan.status !== 'trialing'

const isSameInstant = (left: Date | null, right: Date) => left !== null && left.getTime() === right.getTime()

export const projectionOf = (
  current: PlanBilling,
  subscription: ProviderSubscription,
  now: Date,
  seatsAfterUnsentPurchases: number,
): Projection => {
  if (current.plan === 'enterprise') return { kind: 'ignored' }
  if (isAwaitingFirstPayment(subscription)) return { kind: 'ignored' }
  const state = subscriptionStateOf(subscription)
  const isCurrentSubscription = current.subscriptionId === subscription.id
  if (!isCurrentSubscription && hasLiveSubscription(current))
    return state.status === 'canceled' ? { kind: 'ignored' } : { kind: 'duplicate' }
  if (!isCurrentSubscription && state.status === 'canceled') return { kind: 'ignored' }
  const isTeam = state.plan === 'team'
  const isSamePeriod = isCurrentSubscription && isSameInstant(current.currentPeriodStart, state.currentPeriodStart)
  const graceEndsAt = isTeam && state.status === 'past_due' ? (current.graceEndsAt ?? graceEndOf(now)) : null
  const fellToStarter = current.plan === 'team' && !isTeam
  return {
    kind: 'projected',
    fellToStarter,
    graceStarted: graceEndsAt !== null && current.graceEndsAt === null,
    plan: {
      plan: state.plan,
      status: state.status,
      interval: state.interval,
      subscriptionId: subscription.id,
      trialEndsAt: state.trialEndsAt,
      currentPeriodStart: state.currentPeriodStart,
      currentPeriodEnd: state.currentPeriodEnd,
      seatsPaid: !isTeam ? 0 : Math.max(isSamePeriod ? current.seatsPaid : 0, state.seats, seatsAfterUnsentPurchases),
      seatsAtRenewal: isTeam && isSamePeriod ? current.seatsAtRenewal : null,
      graceEndsAt,
      fellToStarterAt: isTeam ? null : fellToStarter ? now : current.fellToStarterAt,
      runtimeOffer: current.runtimeOffer,
      runtimeLimit: current.runtimeLimit,
      usageSubscriptionId: current.usageSubscriptionId,
      isUsageSubscriptionPastDue: current.isUsageSubscriptionPastDue,
      endedUsageSubscriptionId: current.endedUsageSubscriptionId,
    },
  }
}
