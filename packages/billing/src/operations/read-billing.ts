import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import type { Billing } from '../domain/billing.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'
import { addsPaidSeat } from '../domain/seats.ts'
import { readRuntimeMonth } from './read-runtime-month.ts'

type Dependencies = { transactor: BillingTransactor; provider: BillingProvider | undefined }

export const readBilling = (
  { transactor, provider }: Dependencies,
  { billing, memberId, now }: { billing: Billing; memberId: MemberId; now: Date },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    const plan = billing === 'off' ? undefined : await ledger.lockPlan()
    if (!plan) return { billing, plan: null }
    const isUpgradable = plan.plan === 'starter' && !hasLiveSubscription(plan)
    return {
      billing,
      plan: {
        plan: plan.plan,
        status: plan.status,
        interval: plan.interval,
        seatsInUse: await ledger.countSeatsInUse(),
        seatsPaid: plan.seatsPaid,
        seatsAtRenewal: plan.seatsAtRenewal,
        trialEndsAt: plan.trialEndsAt?.toISOString() ?? null,
        currentPeriodEnd: plan.currentPeriodEnd?.toISOString() ?? null,
        graceEndsAt: plan.graceEndsAt?.toISOString() ?? null,
        hasBillingAccount: (await ledger.customerId()) !== null,
        purchases: (await ledger.purchaseNotices()).map((purchase) => ({
          id: purchase.id,
          memberName: purchase.memberName,
          seats: purchase.seats,
          purchasedAt: purchase.purchasedAt.toISOString(),
        })),
        offers: isUpgradable && provider ? await provider.offersOf() : [],
        runtimeHours: await readRuntimeMonth(ledger, plan, now),
      },
    }
  })

export const readSeatNotice = (
  { transactor }: { transactor: BillingTransactor },
  { billing, memberId }: { billing: Billing; memberId: MemberId },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'members.invite')
    const plan = billing === 'off' ? undefined : await ledger.lockPlan()
    if (plan?.plan !== 'team' || !hasLiveSubscription(plan)) return { addsPaidSeat: false }
    const count = { seatsInUse: await ledger.countSeatsInUse(), seatsPaid: plan.seatsPaid }
    return { addsPaidSeat: addsPaidSeat(count, await ledger.countPendingInvites()) }
  })
