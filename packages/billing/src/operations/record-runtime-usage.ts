import type { BillingLedger, BillingTransactor } from '../contracts/billing-ledger.ts'
import { hostSizes } from '../domain/plans.ts'
import {
  allowanceSecondsOf,
  endOfUtcDay,
  extraSecondsOf,
  monthStartOf,
  type RuntimeOffer,
  runtimeReportDaysOf,
} from '../domain/runtime-hours.ts'

const earlierOf = (left: Date, right: Date) => (left < right ? left : right)

const recordDay = async (ledger: BillingLedger, offer: RuntimeOffer, { day, now }: { day: Date; now: Date }) => {
  const monthStart = monthStartOf(day)
  const extra = extraSecondsOf(
    allowanceSecondsOf(offer, null),
    await ledger.teamHostSeconds(monthStart, earlierOf(endOfUtcDay(day), now)),
  )
  const reported = await ledger.reportedRuntimeSeconds(monthStart, day)
  for (const size of hostSizes)
    await ledger.recordRuntimeReport({ day, size, seconds: Math.max(extra[size] - reported[size], 0) }, now)
}

export const recordRuntimeUsageIn = async (ledger: BillingLedger, { lastDay, now }: { lastDay: Date; now: Date }) => {
  const plan = await ledger.lockPlan()
  if (!plan?.usageSubscriptionId || !plan.runtimeOffer || !(await ledger.customerId())) return
  for (const day of runtimeReportDaysOf(await ledger.lastRuntimeReportDay(), lastDay))
    await recordDay(ledger, plan.runtimeOffer, { day, now })
}

export const recordRuntimeUsage = (
  { transactor }: { transactor: BillingTransactor },
  input: { lastDay: Date; now: Date },
) => transactor.run((ledger) => recordRuntimeUsageIn(ledger, input))
