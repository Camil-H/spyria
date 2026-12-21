import type { Offer } from './offers.ts'
import type { WorkspacePlanName } from './plans.ts'
import type { BillingInterval, SubscriptionStatus } from './subscription.ts'

export type SeatPurchaseNoticeView = Readonly<{
  id: string
  memberName: string | null
  seats: number
  purchasedAt: string
}>

export type PlanBillingView = Readonly<{
  plan: WorkspacePlanName
  status: SubscriptionStatus | null
  interval: BillingInterval | null
  seatsInUse: number
  seatsPaid: number
  seatsAtRenewal: number | null
  trialEndsAt: string | null
  currentPeriodEnd: string | null
  graceEndsAt: string | null
  hasBillingAccount: boolean
  purchases: readonly SeatPurchaseNoticeView[]
  offers: readonly Offer[]
}>

export type BillingView = Readonly<{ billing: 'off' | 'stripe'; plan: PlanBillingView | null }>
