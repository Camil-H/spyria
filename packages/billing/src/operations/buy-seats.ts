import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import { NoSubscription } from '../domain/errors.ts'
import { hasLiveSubscription, type PlanBilling } from '../domain/plan-billing.ts'
import {
  prorationDateOf,
  renewalSeatsOf,
  seatAdditionOf,
  seatPlanOf,
  seatsAtRenewalFrom,
  seatsToBuyFrom,
} from '../domain/seats.ts'

type Dependencies = { transactor: BillingTransactor }

const requireLiveTeam = (plan: PlanBilling | undefined) => {
  if (plan?.plan !== 'team' || !hasLiveSubscription(plan) || !plan.currentPeriodStart || !plan.subscriptionId)
    throw new NoSubscription()
  return { ...plan, currentPeriodStart: plan.currentPeriodStart, subscriptionId: plan.subscriptionId }
}

export const addSeats = (
  { transactor }: Dependencies,
  { memberId, seats, now }: { memberId: MemberId; seats: unknown; now: Date },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    const count = seatsToBuyFrom(seats)
    const plan = requireLiveTeam(await ledger.lockPlan())
    const seatCount = { seatsInUse: await ledger.countSeatsInUse(), seatsPaid: plan.seatsPaid }
    const { seatsToBuy } = seatAdditionOf(seatPlanOf(seatCount, plan.seatsAtRenewal), count)
    const seatsPaid = seatsToBuy > 0 ? Math.max(plan.seatsPaid, seatCount.seatsInUse) + seatsToBuy : plan.seatsPaid
    const seatsAtRenewal = renewalSeatsOf(seatCount, plan.seatsAtRenewal) + count
    if (seatsToBuy > 0)
      await ledger.recordPurchase({
        id: crypto.randomUUID(),
        subscriptionId: plan.subscriptionId,
        memberId: null,
        purchasedBy: memberId,
        seats: seatsPaid - plan.seatsPaid,
        seatsAfter: seatsPaid,
        purchasedAt: now,
        proratedFrom: prorationDateOf(now, plan.currentPeriodStart),
      })
    await ledger.savePlan({ ...plan, seatsPaid, seatsAtRenewal: Math.min(seatsAtRenewal, seatsPaid) })
    await ledger.sendSeatsLater()
  })

export const setSeatsAtRenewal = (
  { transactor }: Dependencies,
  { memberId, seats }: { memberId: MemberId; seats: unknown },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    const plan = requireLiveTeam(await ledger.lockPlan())
    const seatsAtRenewal = seatsAtRenewalFrom(seats, {
      seatsInUse: await ledger.countSeatsInUse(),
      seatsPaid: plan.seatsPaid,
    })
    await ledger.savePlan({ ...plan, seatsAtRenewal })
    await ledger.sendSeatsLater()
  })

export const dismissSeatPurchase = (
  { transactor }: Dependencies,
  { memberId, purchaseId, now }: { memberId: MemberId; purchaseId: unknown; now: Date },
) =>
  transactor.run(async (ledger) => {
    await requireWorkspacePermission(ledger, memberId, 'billing.manage')
    if (typeof purchaseId === 'string') await ledger.dismissPurchase(purchaseId, now)
  })
