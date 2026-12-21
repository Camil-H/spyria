import type { BillingProvider } from '../contracts/billing-provider.ts'
import { BillingProviderFailed, OffersMissing } from '../domain/errors.ts'
import { type Offer, offerNames } from '../domain/offers.ts'
import type { StripeSettings } from '../domain/stripe-settings.ts'
import type { BillingInterval, ProviderInvoice, ProviderSubscription } from '../domain/subscription.ts'

export const stripeApiVersion = '2026-12-16.endive'
const stripeApiOrigin = 'https://api.stripe.com'

type Parameters = Readonly<Record<string, unknown>>

const appendParameters = (form: URLSearchParams, value: unknown, name: string) => {
  if (value === undefined || value === null) return
  if (Array.isArray(value))
    for (const [index, item] of value.entries()) appendParameters(form, item, `${name}[${index}]`)
  else if (typeof value === 'object')
    for (const [key, item] of Object.entries(value)) appendParameters(form, item, name ? `${name}[${key}]` : key)
  else form.append(name, String(value))
}

export const stripeFormOf = (parameters: Parameters) => {
  const form = new URLSearchParams()
  appendParameters(form, parameters, '')
  return form
}

type StripeSubscription = {
  id: string
  customer: string
  status: string
  trial_end: number | null
  metadata: Record<string, string | undefined>
  items: {
    data: {
      id: string
      quantity: number
      current_period_start: number
      current_period_end: number
      price: { recurring: { interval: string } | null }
    }[]
  }
  latest_invoice: {
    id: string
    status: ProviderInvoice['status']
    amount_due: number
    currency: string
    attempt_count: number
  } | null
}

const dateOfSeconds = (seconds: number) => new Date(seconds * 1000)

const subscriptionFrom = (subscription: StripeSubscription): ProviderSubscription => {
  const [item] = subscription.items.data
  if (!item) throw new BillingProviderFailed()
  const invoice = subscription.latest_invoice
  return {
    id: subscription.id,
    customerId: subscription.customer,
    workspaceId: subscription.metadata.workspace_id ?? null,
    trialAddress: subscription.metadata.trial_address ?? null,
    providerStatus: subscription.status,
    interval: (item.price.recurring?.interval === 'year' ? 'year' : 'month') satisfies BillingInterval,
    seats: item.quantity,
    trialEndsAt: subscription.trial_end === null ? null : dateOfSeconds(subscription.trial_end),
    currentPeriodStart: dateOfSeconds(item.current_period_start),
    currentPeriodEnd: dateOfSeconds(item.current_period_end),
    latestInvoice:
      invoice === null
        ? null
        : {
            id: invoice.id,
            status: invoice.status,
            amountDue: invoice.amount_due,
            currency: invoice.currency,
            attemptCount: invoice.attempt_count,
          },
  }
}

export const createStripeBillingProvider = (
  { secretKey, lookupKeys }: Pick<StripeSettings, 'secretKey' | 'lookupKeys'>,
  { origin = stripeApiOrigin, fetchStripe = fetch }: { origin?: string; fetchStripe?: typeof fetch } = {},
): BillingProvider => {
  const request = async <Body>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    parameters: Parameters = {},
    idempotencyKey?: string,
  ) => {
    const form = stripeFormOf(parameters)
    const response = await fetchStripe(`${origin}${path}${method === 'POST' ? '' : `?${form}`}`, {
      method,
      headers: {
        authorization: `Bearer ${secretKey}`,
        'stripe-version': stripeApiVersion,
        ...(method === 'POST' && { 'content-type': 'application/x-www-form-urlencoded' }),
        ...(idempotencyKey && { 'idempotency-key': idempotencyKey }),
      },
      ...(method === 'POST' && { body: form }),
    })
    if (!response.ok) throw new BillingProviderFailed()
    return (await response.json()) as Body
  }
  const retrieveSubscription = (subscriptionId: string) =>
    request<StripeSubscription>('GET', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      expand: ['latest_invoice'],
    })
  const setQuantity = async (
    subscriptionId: string,
    quantity: number,
    proration: Parameters,
    idempotencyKey?: string,
  ) => {
    const subscription = await retrieveSubscription(subscriptionId)
    const [item] = subscription.items.data
    if (!item) throw new BillingProviderFailed()
    if (item.quantity === quantity && proration.proration_behavior === 'none') return
    await request(
      'POST',
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { items: [{ id: item.id, quantity }], ...proration },
      idempotencyKey,
    )
  }
  let offers: readonly Offer[] | undefined
  return {
    offersOf: async () => {
      if (offers) return offers
      const { data } = await request<{
        data: { id: string; lookup_key: string | null; unit_amount: number | null; currency: string }[]
      }>('GET', '/v1/prices', { active: true, lookup_keys: Object.values(lookupKeys) })
      const found = offerNames.flatMap((name) => {
        const price = data.find((candidate) => candidate.lookup_key === lookupKeys[name])
        return price
          ? [
              {
                name,
                priceId: price.id,
                interval: name === 'team-monthly' ? ('month' as const) : ('year' as const),
                unitAmount: price.unit_amount ?? 0,
                currency: price.currency,
              },
            ]
          : []
      })
      const missing = offerNames.filter((name) => !found.some((offer) => offer.name === name))
      if (missing.length > 0) throw new OffersMissing(missing.map((name) => lookupKeys[name]))
      offers = found
      return offers
    },
    createCustomer: async ({ workspaceId, name, email }) =>
      (
        await request<{ id: string }>(
          'POST',
          '/v1/customers',
          { name, email, metadata: { workspace_id: workspaceId } },
          `customer-${workspaceId}`,
        )
      ).id,
    checkoutUrl: async ({ workspaceId, customerId, offer, seats, trialDays, trialAddress, returnUrl }) =>
      (
        await request<{ url: string }>('POST', '/v1/checkout/sessions', {
          mode: 'subscription',
          customer: customerId,
          client_reference_id: workspaceId,
          line_items: [{ price: offer.priceId, quantity: seats }],
          subscription_data: {
            metadata: { workspace_id: workspaceId, ...(trialAddress && { trial_address: trialAddress }) },
            ...(trialDays !== null && {
              trial_period_days: trialDays,
              trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
            }),
          },
          metadata: { workspace_id: workspaceId },
          payment_method_collection: 'always',
          billing_address_collection: 'required',
          tax_id_collection: { enabled: true },
          automatic_tax: { enabled: true },
          customer_update: { address: 'auto', name: 'auto' },
          allow_promotion_codes: true,
          success_url: `${returnUrl}?checkout=done`,
          cancel_url: returnUrl,
        })
      ).url,
    portalUrl: async ({ customerId, returnUrl }) =>
      (
        await request<{ url: string }>('POST', '/v1/billing_portal/sessions', {
          customer: customerId,
          return_url: returnUrl,
        })
      ).url,
    purchaseSeats: async ({ subscriptionId, seats, seatsAfter, proratedFrom, idempotencyKey }) => {
      await setQuantity(subscriptionId, seatsAfter - seats, { proration_behavior: 'none' }, `${idempotencyKey}-base`)
      await setQuantity(
        subscriptionId,
        seatsAfter,
        {
          proration_behavior: 'always_invoice',
          proration_date: Math.floor(proratedFrom.getTime() / 1000),
          payment_behavior: 'allow_incomplete',
        },
        idempotencyKey,
      )
    },
    setSeatsAtRenewal: ({ subscriptionId, seats }) =>
      setQuantity(subscriptionId, seats, { proration_behavior: 'none' }),
    cancelSubscription: async ({ subscriptionId, refund }) => {
      const subscription = await retrieveSubscription(subscriptionId)
      if (subscription.status !== 'canceled')
        await request('DELETE', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`)
      if (!refund || subscription.latest_invoice?.status !== 'paid') return
      const { data } = await request<{ data: { payment: { payment_intent?: string | null } }[] }>(
        'GET',
        '/v1/invoice_payments',
        { invoice: subscription.latest_invoice.id },
      )
      for (const { payment } of data)
        if (payment.payment_intent)
          await request(
            'POST',
            '/v1/refunds',
            { payment_intent: payment.payment_intent },
            `refund-${payment.payment_intent}`,
          )
    },
    subscriptionOf: async (subscriptionId) => subscriptionFrom(await retrieveSubscription(subscriptionId)),
  }
}
