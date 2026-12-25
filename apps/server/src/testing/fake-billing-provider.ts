import {
  type BillingProvider,
  billingWebhookPath,
  type CheckoutRequest,
  createStripeEventVerifier,
  MeterEventRefused,
  type Offer,
  type ProviderInvoice,
  type ProviderSubscription,
  type RuntimeOffer,
  type RuntimeUsageReport,
  stripeSignatureOf,
  type UsageSubscriptionRequest,
} from '@spyria/billing/server'
import { testAuthSettings } from './testing.ts'

export const fakeStripeWebhookSecret = 'whsec_fake_stripe_for_tests'

type Mutable<Value> = { -readonly [Key in keyof Value]: Value[Key] }
type SeatCharge = Readonly<{
  idempotencyKey: string
  subscriptionId: string
  seats: number
  seatsAfter: number
  proratedFrom: Date
  purchasedAt: Date
  isDeclined: boolean
}>
type Request = { request: (path: string, init: RequestInit) => Response | Promise<Response> }

const dayMilliseconds = 24 * 60 * 60 * 1000

export const fakeOffers: readonly Offer[] = [
  { name: 'team-monthly', priceId: 'price_team_monthly', interval: 'month', unitAmount: 1200, currency: 'usd' },
  { name: 'team-yearly', priceId: 'price_team_yearly', interval: 'year', unitAmount: 13200, currency: 'usd' },
]

export const fakeRuntimeOffer: RuntimeOffer = {
  includedHours: { small: 30, medium: 12, large: 3 },
  trialDays: 7,
  pricePerHour: { small: 50, medium: 200, large: 800 },
  currency: 'usd',
}

export const createFakeBillingProvider = ({ origin = testAuthSettings.appOrigin } = {}) => {
  let counter = 0
  const nextId = (prefix: string) => `${prefix}_fake_${++counter}`
  const customers: { id: string; workspaceId: string; email: string }[] = []
  const checkouts: (CheckoutRequest & { id: string })[] = []
  const subscriptions = new Map<string, Mutable<ProviderSubscription>>()
  const seatCharges: SeatCharge[] = []
  const renewals: { subscriptionId: string; seats: number }[] = []
  const cancellations: { subscriptionId: string; refund: boolean; invoiceNow?: boolean }[] = []
  const usageSubscriptions: (UsageSubscriptionRequest & { id: string })[] = []
  const runtimeReports: RuntimeUsageReport[] = []
  const runtimeReportSends: RuntimeUsageReport[] = []
  let failingRuntimeSize: RuntimeUsageReport['size'] | null = null
  let runtimeFailure: 'refused' | 'lost' = 'refused'
  let declinesCharges = false
  let runtimeOffer = fakeRuntimeOffer
  const subscriptionNamed = (subscriptionId: string) => {
    const subscription = subscriptions.get(subscriptionId)
    if (!subscription) throw new Error(`The fake Stripe has no subscription ${subscriptionId}`)
    return subscription
  }
  const invoiceOf = (status: ProviderInvoice['status'], amountDue: number, attemptCount: number): ProviderInvoice => ({
    id: nextId('in'),
    status,
    amountDue,
    currency: 'usd',
    attemptCount,
  })
  const failPayment = (subscriptionId: string) => {
    const subscription = subscriptionNamed(subscriptionId)
    subscription.providerStatus = 'past_due'
    subscription.latestInvoice = invoiceOf('open', 1200, 1)
  }
  const provider: BillingProvider = {
    offersOf: async () => fakeOffers,
    runtimeOfferOf: async () => runtimeOffer,
    createUsageSubscription: async (request) => {
      const known = usageSubscriptions.find((usage) => usage.idempotencyKey === request.idempotencyKey)
      if (known) return known.id
      const usage = { ...request, id: nextId('sub_usage') }
      usageSubscriptions.push(usage)
      const now = new Date()
      subscriptions.set(usage.id, {
        id: usage.id,
        customerId: request.customerId,
        workspaceId: request.workspaceId,
        trialAddress: null,
        isUsageOnly: true,
        providerStatus: 'active',
        interval: 'month',
        seats: 0,
        trialEndsAt: null,
        currentPeriodStart: now,
        currentPeriodEnd: new Date(now.getTime() + 30 * dayMilliseconds),
        latestInvoice: null,
      })
      return usage.id
    },
    reportRuntimeUsage: async (report) => {
      if (report.size === failingRuntimeSize && runtimeFailure === 'refused') throw new MeterEventRefused()
      runtimeReportSends.push(report)
      if (!runtimeReports.some((known) => known.identifier === report.identifier)) runtimeReports.push(report)
      if (report.size === failingRuntimeSize)
        throw new Error('The fake Stripe took this meter event but its answer was lost')
    },
    createCustomer: async ({ workspaceId, email }) => {
      const customer = { id: nextId('cus'), workspaceId, email }
      customers.push(customer)
      return customer.id
    },
    checkoutUrl: async (request) => {
      const id = nextId('cs')
      checkouts.push({ ...request, id })
      return `${origin}/test/fake-stripe/checkout/${id}`
    },
    portalUrl: async ({ customerId, returnUrl }) =>
      `${origin}/test/fake-stripe/portal?customer=${customerId}&return=${encodeURIComponent(returnUrl)}`,
    purchaseSeats: async (request) => {
      if (seatCharges.some((charge) => charge.idempotencyKey === request.idempotencyKey)) return
      seatCharges.push({ ...request, isDeclined: declinesCharges })
      const subscription = subscriptionNamed(request.subscriptionId)
      subscription.seats = request.seatsAfter
      if (declinesCharges) failPayment(request.subscriptionId)
      else subscription.latestInvoice = invoiceOf('paid', 1200 * request.seats, 1)
    },
    setSeatsAtRenewal: async ({ subscriptionId, seats }) => {
      renewals.push({ subscriptionId, seats })
      subscriptionNamed(subscriptionId).seats = seats
    },
    cancelSubscription: async ({ subscriptionId, refund, invoiceNow }) => {
      cancellations.push({ subscriptionId, refund, ...(invoiceNow && { invoiceNow }) })
      subscriptionNamed(subscriptionId).providerStatus = 'canceled'
    },
    subscriptionOf: async (subscriptionId) => ({ ...subscriptionNamed(subscriptionId) }),
  }
  const completeCheckout = (checkoutId = checkouts.at(-1)?.id, now = new Date()) => {
    const checkout = checkouts.find((candidate) => candidate.id === checkoutId)
    if (!checkout) throw new Error(`The fake Stripe has no checkout ${checkoutId}`)
    const periodDays = checkout.trialDays ?? (checkout.offer.interval === 'year' ? 365 : 30)
    const subscription: Mutable<ProviderSubscription> = {
      id: nextId('sub'),
      customerId: checkout.customerId,
      workspaceId: checkout.workspaceId,
      trialAddress: checkout.trialAddress,
      isUsageOnly: false,
      providerStatus: checkout.trialDays === null ? 'active' : 'trialing',
      interval: checkout.offer.interval,
      seats: checkout.seats,
      trialEndsAt: checkout.trialDays === null ? null : new Date(now.getTime() + checkout.trialDays * dayMilliseconds),
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + periodDays * dayMilliseconds),
      latestInvoice: invoiceOf('paid', checkout.trialDays === null ? checkout.offer.unitAmount * checkout.seats : 0, 1),
    }
    subscriptions.set(subscription.id, subscription)
    return subscription.id
  }
  const eventObjectOf = (type: string, subscriptionId: string) => {
    if (type.startsWith('checkout.session.'))
      return { object: 'checkout.session', id: nextId('cs'), subscription: subscriptionId }
    if (type.startsWith('invoice.'))
      return { object: 'invoice', id: nextId('in'), parent: { subscription_details: { subscription: subscriptionId } } }
    return { object: 'subscription', id: subscriptionId }
  }
  const signedEvent = async (
    type: string,
    subscriptionId: string,
    { eventId = nextId('evt'), secret = fakeStripeWebhookSecret, at = new Date() } = {},
  ) => {
    const body = JSON.stringify({ id: eventId, type, data: { object: eventObjectOf(type, subscriptionId) } })
    return { eventId, body, signature: await stripeSignatureOf(secret, body, Math.floor(at.getTime() / 1000)) }
  }
  const deliver = async (
    app: Request,
    type: string,
    subscriptionId: string,
    options: Parameters<typeof signedEvent>[2] & { databaseName?: string } = {},
  ) => {
    const { body, signature, eventId } = await signedEvent(type, subscriptionId, options)
    const query = options.databaseName ? `?db=${encodeURIComponent(options.databaseName)}` : ''
    const response = await app.request(`${billingWebhookPath}${query}`, {
      method: 'POST',
      headers: { 'stripe-signature': signature, 'content-type': 'application/json' },
      body,
    })
    return { eventId, status: response.status, body: (await response.json()) as { outcome?: string; error?: string } }
  }
  return {
    provider,
    verifier: createStripeEventVerifier(fakeStripeWebhookSecret),
    customers,
    checkouts,
    subscriptions,
    seatCharges,
    renewals,
    cancellations,
    usageSubscriptions,
    runtimeReports,
    runtimeReportSends,
    failRuntimeReportsOf: (size: RuntimeUsageReport['size'] | null, failure: 'refused' | 'lost' = 'refused') => {
      failingRuntimeSize = size
      runtimeFailure = failure
    },
    completeCheckout,
    failPayment,
    pay: (subscriptionId: string) => {
      const subscription = subscriptionNamed(subscriptionId)
      subscription.providerStatus = 'active'
      subscription.trialEndsAt = null
      subscription.latestInvoice = invoiceOf('paid', 1200 * subscription.seats, 2)
    },
    openLastInvoice: (subscriptionId: string) => {
      subscriptionNamed(subscriptionId).latestInvoice = invoiceOf('open', 1200, 0)
    },
    failLastInvoice: (subscriptionId: string) => {
      const subscription = subscriptionNamed(subscriptionId)
      subscription.latestInvoice = invoiceOf('open', subscription.latestInvoice?.amountDue ?? 1200, 1)
    },
    payLastInvoice: (subscriptionId: string) => {
      const subscription = subscriptionNamed(subscriptionId)
      subscription.latestInvoice = invoiceOf('paid', subscription.latestInvoice?.amountDue ?? 0, 2)
    },
    cancel: (subscriptionId: string) => {
      subscriptionNamed(subscriptionId).providerStatus = 'canceled'
    },
    setRuntimeOffer: (offer: RuntimeOffer) => {
      runtimeOffer = offer
    },
    declineCharges: (isDeclined: boolean) => {
      declinesCharges = isDeclined
    },
    signedEvent,
    deliver,
    reset: () => {
      customers.splice(0)
      checkouts.splice(0)
      subscriptions.clear()
      seatCharges.splice(0)
      renewals.splice(0)
      cancellations.splice(0)
      usageSubscriptions.splice(0)
      runtimeReports.splice(0)
      runtimeReportSends.splice(0)
      failingRuntimeSize = null
      declinesCharges = false
      runtimeOffer = fakeRuntimeOffer
    },
  }
}

export type FakeBillingProvider = ReturnType<typeof createFakeBillingProvider>
