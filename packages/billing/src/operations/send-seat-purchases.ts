import type { BillingTransactor } from '../contracts/billing-ledger.ts'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import { hasLiveSubscription } from '../domain/plan-billing.ts'
import { renewalSeatsOf } from '../domain/seats.ts'

type Dependencies = { transactor: BillingTransactor; provider: BillingProvider }

export const sendNextSeatPurchase = ({ transactor, provider }: Dependencies, { now }: { now: Date }) =>
  transactor.run(async (ledger) => {
    const plan = await ledger.lockPlan()
    if (!plan?.subscriptionId || plan.plan !== 'team' || !hasLiveSubscription(plan)) return 'none_left' as const
    const subscriptionId = plan.subscriptionId
    const [purchase] = await ledger.unsentPurchases(subscriptionId)
    if (purchase) {
      await provider.purchaseSeats({
        subscriptionId,
        seats: purchase.seats,
        seatsAfter: purchase.seatsAfter,
        purchasedAt: purchase.purchasedAt,
        proratedFrom: purchase.proratedFrom,
        idempotencyKey: `seat-purchase-${purchase.id}`,
      })
      await ledger.markPurchaseSent(purchase.id, now)
      return 'sent' as const
    }
    await provider.setSeatsAtRenewal({
      subscriptionId,
      seats: renewalSeatsOf(
        { seatsInUse: await ledger.countSeatsInUse(), seatsPaid: plan.seatsPaid },
        plan.seatsAtRenewal,
      ),
    })
    return 'none_left' as const
  })
