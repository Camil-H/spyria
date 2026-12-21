import type { BillingLedger } from '../contracts/billing-ledger.ts'
import { isLiveTeam, type PlanBilling } from '../domain/plan-billing.ts'
import { monthStartOf, runtimeMonthOf } from '../domain/runtime-hours.ts'

export const seatsWithHoursOf = async (ledger: BillingLedger, plan: PlanBilling) =>
  Math.max(plan.seatsPaid, await ledger.countSeatsInUse())

export const runtimeMonthAt = async (ledger: BillingLedger, plan: PlanBilling | undefined, now: Date) => {
  if (!isLiveTeam(plan) || !plan.runtimeOffer) return null
  const trialStart = plan.status === 'trialing' ? (plan.currentPeriodStart ?? now) : null
  return runtimeMonthOf({
    offer: plan.runtimeOffer,
    seats: await seatsWithHoursOf(ledger, plan),
    usedSeconds: await ledger.createdHostSeconds(trialStart ?? monthStartOf(now), now),
    limit: plan.runtimeLimit,
    trialStart,
  })
}
