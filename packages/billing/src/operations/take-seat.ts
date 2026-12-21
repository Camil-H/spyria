import type { MemberId } from '@spyria/kernel'
import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { Billing } from '../domain/billing.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'
import { prorationDateOf, seatTakingOf } from '../domain/seats.ts'

type Dependencies = { transactor: BillingTransactor }
type Input = { billing: Billing; memberId: MemberId; purchasedBy: MemberId; now: Date }

export const takeSeat = ({ transactor }: Dependencies, { billing, memberId, purchasedBy, now }: Input) =>
  billing === 'off'
    ? Promise.resolve({ kind: 'free' } as const)
    : transactor.run(async (ledger) => {
        const plan = await ledger.lockPlan()
        if (plan?.plan !== 'team' || !hasLiveSubscription(plan) || !plan.currentPeriodStart || !plan.subscriptionId)
          return { kind: 'free' } as const
        const taking = seatTakingOf({ seatsInUse: await ledger.countSeatsInUse(), seatsPaid: plan.seatsPaid })
        if (taking.kind === 'free') {
          await ledger.sendSeatsLater()
          return taking
        }
        await ledger.recordPurchase({
          id: crypto.randomUUID(),
          subscriptionId: plan.subscriptionId,
          memberId,
          purchasedBy,
          seats: taking.seats,
          seatsAfter: taking.seatsAfter,
          purchasedAt: now,
          proratedFrom: prorationDateOf(now, plan.currentPeriodStart),
        })
        await ledger.savePlan({ ...plan, seatsPaid: taking.seatsAfter })
        await ledger.sendSeatsLater()
        return taking
      })

export const releaseSeat = ({ transactor }: Dependencies, { billing }: { billing: Billing }) =>
  billing === 'off'
    ? Promise.resolve()
    : transactor.run(async (ledger) => {
        const plan = await ledger.lockPlan()
        if (plan?.plan === 'team' && hasLiveSubscription(plan)) await ledger.sendSeatsLater()
      })
