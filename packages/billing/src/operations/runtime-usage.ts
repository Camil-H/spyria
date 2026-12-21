import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { BillingLedger, BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import type { Billing } from '../domain/billing.ts'
import { NoSubscription } from '../domain/errors.ts'
import { isLiveTeam, isPaidTeam, type PlanBilling } from '../domain/plan-billing.ts'
import { hostSizes } from '../domain/plans.ts'
import {
  allowanceSecondsOf,
  endOfUtcDay,
  extraSecondsOf,
  lastFinishedDayOf,
  meterSettleMilliseconds,
  monthStartOf,
  type RuntimeOffer,
  runtimeLimitFrom,
  runtimeReportDaysOf,
} from '../domain/runtime-hours.ts'
import { startOfUtcDay } from '../domain/seats.ts'
import { runtimeMonthAt, seatsWithHoursOf } from './runtime-month.ts'

type Dependencies = { transactor: BillingTransactor; provider: BillingProvider }

export const keepRuntimeOffer = ({ transactor, provider }: Dependencies) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (isLiveTeam(plan)) await ledger.savePlan({ ...plan, runtimeOffer: await provider.runtimeOfferOf() })
  })

export const startUsageSubscription = ({ transactor, provider }: Dependencies) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    const customerId = await ledger.customerId()
    if (!isPaidTeam(plan) || plan.usageSubscriptionId || !plan.subscriptionId || !customerId) return
    const usageSubscriptionId = await provider.createUsageSubscription({
      workspaceId: (await ledger.workspace()).id,
      customerId,
      paymentMethodOfSubscription: plan.subscriptionId,
      idempotencyKey: `usage-subscription-${plan.subscriptionId}`,
    })
    await ledger.savePlan({ ...plan, usageSubscriptionId })
  })

const earlierOf = (left: Date, right: Date) => (left < right ? left : right)

const reportDay = async (
  { ledger, provider }: { ledger: BillingLedger; provider: BillingProvider },
  {
    offer,
    seats,
    customerId,
    workspaceId,
  }: { offer: RuntimeOffer; seats: number; customerId: string; workspaceId: string },
  { day, until, now }: { day: Date; until: Date; now: Date },
) => {
  const monthStart = monthStartOf(day)
  const extra = extraSecondsOf(
    allowanceSecondsOf(offer, seats, null),
    await ledger.createdHostSeconds(monthStart, earlierOf(endOfUtcDay(day), until)),
  )
  const reported = await ledger.reportedRuntimeSeconds(monthStart, day)
  for (const size of hostSizes) {
    const seconds = Math.max(extra[size] - reported[size], 0)
    const isFirstReport = await ledger.recordRuntimeReport({ day, size, seconds }, now)
    if (isFirstReport && seconds > 0)
      await provider.reportRuntimeUsage({
        customerId,
        size,
        seconds,
        at: now,
        identifier: `runtime-usage-${workspaceId}-${day.toISOString().slice(0, 10)}-${size}`,
      })
  }
}

type ReportWindow = { lastDay: Date; until: Date; now: Date }

const reportUsageDays = async (
  dependencies: { ledger: BillingLedger; provider: BillingProvider },
  plan: PlanBilling,
  { lastDay, until, now }: ReportWindow,
) => {
  const { ledger } = dependencies
  const customerId = await ledger.customerId()
  if (!customerId || !plan.runtimeOffer) return 'nothing_to_report' as const
  const account = {
    offer: plan.runtimeOffer,
    seats: await seatsWithHoursOf(ledger, plan),
    customerId,
    workspaceId: (await ledger.workspace()).id,
  }
  for (const day of runtimeReportDaysOf((await ledger.lastRuntimeReport())?.day ?? null, lastDay))
    await reportDay(dependencies, account, { day, until, now })
  return 'reported' as const
}

const settleWaitOf = (lastReport: { reportedAt: Date } | null, now: Date) =>
  lastReport ? Math.max(lastReport.reportedAt.getTime() + meterSettleMilliseconds - now.getTime(), 0) : 0

const closeUsageSubscription = async (
  { ledger, provider }: { ledger: BillingLedger; provider: BillingProvider },
  plan: PlanBilling & { usageSubscriptionId: string },
) => {
  await provider.cancelSubscription({ subscriptionId: plan.usageSubscriptionId, refund: false, invoiceNow: true })
  await ledger.savePlan({ ...plan, usageSubscriptionId: null })
}

const hasUsageSubscription = (plan: PlanBilling | undefined): plan is PlanBilling & { usageSubscriptionId: string } =>
  Boolean(plan?.usageSubscriptionId)

const teamEndOf = (ledger: BillingLedger, plan: PlanBilling) =>
  plan.plan === 'team' ? Promise.resolve(null) : ledger.planChangedAt()

const windowUntil = (endedAt: Date | null, lastDay: Date, now: Date): ReportWindow =>
  endedAt
    ? { lastDay: earlierOf(lastDay, startOfUtcDay(endedAt)), until: earlierOf(endedAt, now), now }
    : { lastDay, until: now, now }

export const reportRuntimeUsage = ({ transactor, provider }: Dependencies, { now }: { now: Date }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (!hasUsageSubscription(plan)) return 'none' as const
    const endedAt = await teamEndOf(ledger, plan)
    const outcome = await reportUsageDays({ ledger, provider }, plan, windowUntil(endedAt, lastFinishedDayOf(now), now))
    if (!endedAt) return 'reported' as const
    const lastReport = await ledger.lastRuntimeReport()
    const isEndReported =
      outcome === 'nothing_to_report' || (lastReport !== null && lastReport.day >= startOfUtcDay(endedAt))
    if (!isEndReported || settleWaitOf(lastReport, now) > 0) return 'reported' as const
    await closeUsageSubscription({ ledger, provider }, plan)
    return 'closed' as const
  })

export const reportUsageAndCloseForErasure = async (
  dependencies: { ledger: BillingLedger; provider: BillingProvider },
  plan: PlanBilling & { usageSubscriptionId: string },
  now: Date,
) => {
  const endedAt = await teamEndOf(dependencies.ledger, plan)
  await reportUsageDays(dependencies, plan, windowUntil(endedAt, startOfUtcDay(now), now))
  const waitMilliseconds = settleWaitOf(await dependencies.ledger.lastRuntimeReport(), now)
  if (waitMilliseconds > 0) return { retryInMilliseconds: waitMilliseconds }
  await closeUsageSubscription(dependencies, plan)
  return undefined
}

export const setRuntimeLimit = (
  { transactor }: { transactor: BillingTransactor },
  { memberId, limit }: { memberId: MemberId; limit: unknown },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    const runtimeLimit = runtimeLimitFrom(limit)
    const plan = await ledger.lockPlan()
    if (!isLiveTeam(plan)) throw new NoSubscription()
    await ledger.savePlan({ ...plan, runtimeLimit })
  })

export const readUsedUpHostSizes = (
  { transactor }: { transactor: BillingTransactor },
  { billing, now }: { billing: Billing; now: Date },
) =>
  transactor.run(async (ledger) => {
    if (billing === 'off') return { sizes: [], isTrial: false }
    const month = await runtimeMonthAt(ledger, await ledger.readPlan(), now)
    return { sizes: month?.usedUpSizes ?? [], isTrial: month?.isTrial ?? false }
  })
