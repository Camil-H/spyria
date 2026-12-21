import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { BillingLedger, BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { NoSubscription } from '../domain/errors.ts'
import { hasLiveSubscription, isLiveTeam, isPaidTeam, type PlanBilling } from '../domain/plan-billing.ts'
import { hostSizes } from '../domain/plans.ts'
import {
  allowanceSecondsOf,
  endOfUtcDay,
  extraSecondsOf,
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

const secondBefore = (instant: Date) => new Date(instant.getTime() - 1000)

const reportDay = async (
  { ledger, provider }: { ledger: BillingLedger; provider: BillingProvider },
  {
    offer,
    seats,
    customerId,
    workspaceId,
  }: { offer: RuntimeOffer; seats: number; customerId: string; workspaceId: string },
  { day, now }: { day: Date; now: Date },
) => {
  const monthStart = monthStartOf(day)
  const dayEnd = endOfUtcDay(day)
  const extra = extraSecondsOf(
    allowanceSecondsOf(offer, seats, null),
    await ledger.createdHostSeconds(monthStart, dayEnd),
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
        at: secondBefore(dayEnd),
        identifier: `runtime-usage-${workspaceId}-${day.toISOString().slice(0, 10)}-${size}`,
      })
  }
}

const hasEndedBefore = (plan: PlanBilling, instant: Date) =>
  !(plan.plan === 'team' && hasLiveSubscription(plan)) && (plan.fellToStarterAt ?? new Date(0)) < instant

export const reportRuntimeUsage = ({ transactor, provider }: Dependencies, { now }: { now: Date }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    const usageSubscriptionId = plan?.usageSubscriptionId
    if (!plan || !usageSubscriptionId) return 'none' as const
    const customerId = await ledger.customerId()
    if (customerId && plan.runtimeOffer) {
      const account = {
        offer: plan.runtimeOffer,
        seats: await seatsWithHoursOf(ledger, plan),
        customerId,
        workspaceId: (await ledger.workspace()).id,
      }
      for (const day of runtimeReportDaysOf(await ledger.lastRuntimeReportDay(), now))
        await reportDay({ ledger, provider }, account, { day, now })
    }
    if (!hasEndedBefore(plan, startOfUtcDay(now))) return 'reported' as const
    await provider.cancelSubscription({ subscriptionId: usageSubscriptionId, refund: false, invoiceNow: true })
    await ledger.savePlan({ ...plan, usageSubscriptionId: null })
    return 'closed' as const
  })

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

export const readUsedUpHostSizes = ({ transactor }: { transactor: BillingTransactor }, { now }: { now: Date }) =>
  transactor.run(async (ledger) => {
    const month = await runtimeMonthAt(ledger, await ledger.readPlan(), now)
    return { sizes: month?.usedUpSizes ?? [], isTrial: month?.isTrial ?? false }
  })
