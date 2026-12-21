import type { BillingLedger, BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { hasLiveSubscription, type PlanBilling } from '../domain/plan-billing.ts'
import { meterSettleMilliseconds } from '../domain/runtime-hours.ts'
import { startOfUtcDay } from '../domain/seats.ts'

type Dependencies = { ledger: BillingLedger; provider: BillingProvider }
type PlanWithUsage = PlanBilling & { usageSubscriptionId: string }

const unsentRetryMilliseconds = 60_000

export const hasUsageSubscription = (plan: PlanBilling | undefined): plan is PlanWithUsage =>
  Boolean(plan?.usageSubscriptionId)

export const usageSubscriptionWaitOf = async (
  ledger: BillingLedger,
  now: Date,
  { waitsForUnsentReports }: { waitsForUnsentReports: boolean },
) => {
  if (waitsForUnsentReports && (await ledger.hasUnsentRuntimeReports())) return unsentRetryMilliseconds
  const lastSentAt = await ledger.lastMeterEventSentAt()
  return lastSentAt ? Math.max(lastSentAt.getTime() + meterSettleMilliseconds - now.getTime(), 0) : 0
}

export const closeUsageSubscriptionOf = async ({ ledger, provider }: Dependencies, plan: PlanWithUsage) => {
  await provider.cancelSubscription({ subscriptionId: plan.usageSubscriptionId, refund: false, invoiceNow: true })
  await ledger.savePlan({ ...plan, usageSubscriptionId: null })
}

const isEveryTeamSecondRecorded = async (ledger: BillingLedger, plan: PlanBilling) => {
  const lastTeamSecond = await ledger.lastTeamHostSecond()
  if (!lastTeamSecond || !plan.runtimeOffer || !(await ledger.customerId())) return true
  const lastReportDay = await ledger.lastRuntimeReportDay()
  return lastReportDay !== null && lastReportDay >= startOfUtcDay(lastTeamSecond)
}

export const closeEndedUsageSubscription = (
  { transactor, provider }: { transactor: BillingTransactor; provider: BillingProvider },
  { now }: { now: Date },
) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (!hasUsageSubscription(plan) || hasLiveSubscription(plan)) return 'open' as const
    if (!(await isEveryTeamSecondRecorded(ledger, plan))) return 'open' as const
    if ((await usageSubscriptionWaitOf(ledger, now, { waitsForUnsentReports: true })) > 0) return 'open' as const
    await closeUsageSubscriptionOf({ ledger, provider }, plan)
    return 'closed' as const
  })
