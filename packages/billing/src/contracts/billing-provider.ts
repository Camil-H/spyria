import type { Offer } from '../domain/offers.ts'
import type { HostSize } from '../domain/plans.ts'
import type { RuntimeOffer } from '../domain/runtime-hours.ts'
import type { ProviderSubscription } from '../domain/subscription.ts'

export type CheckoutRequest = Readonly<{
  workspaceId: string
  customerId: string
  offer: Offer
  seats: number
  trialDays: number | null
  trialAddress: string | null
  returnUrl: string
}>

export type SeatPurchaseRequest = Readonly<{
  subscriptionId: string
  seats: number
  seatsAfter: number
  purchasedAt: Date
  proratedFrom: Date
  idempotencyKey: string
}>

export type UsageSubscriptionRequest = Readonly<{
  workspaceId: string
  customerId: string
  paymentMethodOfSubscription: string
  idempotencyKey: string
}>

export type RuntimeUsageReport = Readonly<{
  customerId: string
  size: HostSize
  seconds: number
  at: Date
  identifier: string
}>

export type BillingProvider = {
  offersOf(): Promise<readonly Offer[]>
  runtimeOfferOf(): Promise<RuntimeOffer>
  createCustomer(request: { workspaceId: string; name: string; email: string }): Promise<string>
  checkoutUrl(request: CheckoutRequest): Promise<string>
  portalUrl(request: { customerId: string; returnUrl: string }): Promise<string>
  purchaseSeats(request: SeatPurchaseRequest): Promise<void>
  setSeatsAtRenewal(request: { subscriptionId: string; seats: number }): Promise<void>
  createUsageSubscription(request: UsageSubscriptionRequest): Promise<string>
  reportRuntimeUsage(report: RuntimeUsageReport): Promise<void>
  cancelSubscription(request: { subscriptionId: string; refund: boolean; invoiceNow?: boolean }): Promise<void>
  subscriptionOf(subscriptionId: string): Promise<ProviderSubscription>
}

export type BillingEvent = Readonly<{ id: string; type: string; subscriptionId: string | null }>

export type BillingEventVerifier = {
  eventFrom(request: { body: string; signature: string | undefined }): Promise<BillingEvent>
}
