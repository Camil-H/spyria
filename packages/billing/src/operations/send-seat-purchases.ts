import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'
import { renewalSeatsOf } from '../domain/seats.ts'

type Dependencies = { transactor: BillingTransactor; provider: BillingProvider }

export const sendSeatPurchases = ({ transactor, provider }: Dependencies, { now }: { now: Date }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (!plan?.subscriptionId || plan.plan !== 'team' || !hasLiveSubscription(plan)) return
    const subscriptionId = plan.subscriptionId
    for (const purchase of await ledger.unsentPurchases(subscriptionId)) {
      await provider.purchaseSeats({
        subscriptionId,
        seats: purchase.seats,
        seatsAfter: purchase.seatsAfter,
        proratedFrom: purchase.proratedFrom,
        idempotencyKey: `seat-purchase-${purchase.id}`,
      })
      await ledger.markPurchaseSent(purchase.id, now)
    }
    const seatsInUse = await ledger.countSeatsInUse()
    await provider.setSeatsAtRenewal({
      subscriptionId,
      seats: renewalSeatsOf({ seatsInUse, seatsPaid: plan.seatsPaid }, plan.seatsAtRenewal),
    })
  })
