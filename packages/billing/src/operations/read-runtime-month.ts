import type { BillingLedger } from '../contracts/billing-ledger.ts'
import { isLiveTeam, type PlanBilling } from '../domain/plan-billing.ts'
import { endOfUtcDay, monthStartOf, runtimeMonthOf } from '../domain/runtime-hours.ts'

export const readRuntimeMonth = async (ledger: BillingLedger, plan: PlanBilling | undefined, now: Date) => {
  if (!isLiveTeam(plan) || !plan.runtimeOffer) return null
  const trialStart = plan.status === 'trialing' ? (plan.currentPeriodStart ?? now) : null
  return runtimeMonthOf({
    offer: plan.runtimeOffer,
    usedSeconds: await ledger.teamHostSecondsUntilNow(trialStart ?? monthStartOf(now), endOfUtcDay(now)),
    limit: plan.runtimeLimit,
    trialStart,
    isExtraPaused: plan.isUsageSubscriptionPastDue,
  })
}
