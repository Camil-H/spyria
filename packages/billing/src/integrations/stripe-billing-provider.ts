import type { BillingProvider } from '../contracts/billing-provider.ts'
import {
  BillingProviderFailed,
  MeterEventRefused,
  OffersMissing,
  PricesInSeveralCurrencies,
  PricesWithoutUnitAmount,
  RuntimePricesMissing,
} from '../domain/errors.ts'
import { type Offer, offerNames } from '../domain/offers.ts'
import { type HostSize, hostSizes } from '../domain/plans.ts'
import type { RuntimeOffer, SizeFigures } from '../domain/runtime-hours.ts'
import { seatPurchaseNoteOf, trialSeatsNoteOf } from '../domain/seats.ts'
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
  invoice_settings?: { description?: string | null }
  metadata: Record<string, string | undefined>
  items: {
    data: {
      id: string
      quantity?: number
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

const usageSubscriptionPurpose = 'runtime_usage'
const secondsPerHour = 3600

type StripeMeteredPrice = {
  id: string
  lookup_key: string | null
  currency: string
  unit_amount_decimal: string | null
  transform_quantity: { divide_by: number } | null
  recurring: { usage_type: string; meter: string | null } | null
}

type StripeMeter = {
  event_name: string
  customer_mapping: { event_payload_key: string }
  value_settings: { event_payload_key: string }
}

type RuntimeMeter = Readonly<{ priceId: string; eventName: string; customerKey: string; valueKey: string }>

const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 409 && status !== 429

const pricePerHourOf = (price: StripeMeteredPrice) =>
  Math.round((Number(price.unit_amount_decimal) * secondsPerHour) / (price.transform_quantity?.divide_by ?? 1))

const requireOneCurrency = (currencies: readonly string[]) => {
  const distinct = [...new Set(currencies.map((currency) => currency.toLowerCase()))]
  if (distinct.length > 1) throw new PricesInSeveralCurrencies(distinct)
}

const subscriptionFrom = (subscription: StripeSubscription): ProviderSubscription => {
  const [item] = subscription.items.data
  if (!item) throw new BillingProviderFailed()
  const invoice = subscription.latest_invoice
  return {
    id: subscription.id,
    customerId: subscription.customer,
    workspaceId: subscription.metadata.workspace_id ?? null,
    trialAddress: subscription.metadata.trial_address ?? null,
    isUsageOnly: subscription.metadata.purpose === usageSubscriptionPurpose,
    providerStatus: subscription.status,
    interval: (item.price.recurring?.interval === 'year' ? 'year' : 'month') satisfies BillingInterval,
    seats: item.quantity ?? 0,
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
  {
    secretKey,
    lookupKeys,
    runtimeLookupKeys,
    includedHours,
    runtimeTrialDays,
  }: Pick<StripeSettings, 'secretKey' | 'lookupKeys' | 'runtimeLookupKeys' | 'includedHours' | 'runtimeTrialDays'>,
  { origin = stripeApiOrigin, fetchStripe = fetch }: { origin?: string; fetchStripe?: typeof fetch } = {},
): BillingProvider => {
  const request = async <Body>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    parameters: Parameters = {},
    idempotencyKey?: string,
    refusal?: () => Error,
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
    if (!response.ok) throw refusal && isRefusal(response.status) ? refusal() : new BillingProviderFailed()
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
  const clearInvoiceNote = async (subscriptionId: string, idempotencyKey?: string) => {
    if (!(await retrieveSubscription(subscriptionId)).invoice_settings?.description) return
    await request(
      'POST',
      `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
      { invoice_settings: { description: '' } },
      idempotencyKey,
    )
  }
  const setTrialSeats = (subscriptionId: string, seats: number, idempotencyKey?: string) =>
    setQuantity(
      subscriptionId,
      seats,
      { proration_behavior: 'none', invoice_settings: { description: trialSeatsNoteOf(seats) } },
      idempotencyKey,
    )
  const isAlreadySentInTrial = (subscription: StripeSubscription, purchasedAt: Date, seatsAfter: number) =>
    subscription.trial_end !== null &&
    purchasedAt.getTime() < subscription.trial_end * 1000 &&
    (subscription.items.data[0]?.quantity ?? 0) >= seatsAfter
  const chargedFromOf = (subscription: StripeSubscription, proratedFrom: Date) =>
    new Date(Math.max(proratedFrom.getTime(), (subscription.items.data[0]?.current_period_start ?? 0) * 1000))
  let offers: readonly Offer[] | undefined
  let runtime: { offer: RuntimeOffer; meters: SizeFigures<RuntimeMeter> } | undefined
  const offersOf = async () => {
    if (offers) return offers
    const { data } = await request<{
      data: { id: string; lookup_key: string | null; unit_amount: number | null; currency: string }[]
    }>('GET', '/v1/prices', { active: true, lookup_keys: Object.values(lookupKeys) })
    const priceOf = (name: (typeof offerNames)[number]) =>
      data.find((candidate) => candidate.lookup_key === lookupKeys[name])
    const missing = offerNames.filter((name) => !priceOf(name))
    if (missing.length > 0) throw new OffersMissing(missing.map((name) => lookupKeys[name]))
    const withoutUnitAmount = offerNames.filter((name) => priceOf(name)?.unit_amount == null)
    if (withoutUnitAmount.length > 0)
      throw new PricesWithoutUnitAmount(withoutUnitAmount.map((name) => lookupKeys[name]))
    const found = offerNames.map((name) => {
      const price = priceOf(name) as { id: string; unit_amount: number; currency: string }
      return {
        name,
        priceId: price.id,
        interval: name === 'team-monthly' ? ('month' as const) : ('year' as const),
        unitAmount: price.unit_amount,
        currency: price.currency,
      }
    })
    requireOneCurrency(found.map((offer) => offer.currency))
    offers = found
    return offers
  }
  const runtimeOf = async () => {
    if (runtime) return runtime
    const { data } = await request<{ data: StripeMeteredPrice[] }>('GET', '/v1/prices', {
      active: true,
      lookup_keys: Object.values(runtimeLookupKeys),
    })
    const priceOf = (size: HostSize) =>
      data.find(
        (candidate) =>
          candidate.lookup_key === runtimeLookupKeys[size] &&
          candidate.recurring?.usage_type === 'metered' &&
          candidate.recurring.meter,
      )
    const missing = hostSizes.filter((size) => !priceOf(size))
    if (missing.length > 0) throw new RuntimePricesMissing(missing.map((size) => runtimeLookupKeys[size]))
    const withoutUnitAmount = hostSizes.filter((size) => priceOf(size)?.unit_amount_decimal == null)
    if (withoutUnitAmount.length > 0)
      throw new PricesWithoutUnitAmount(withoutUnitAmount.map((size) => runtimeLookupKeys[size]))
    requireOneCurrency([
      ...(await offersOf()).map((offer) => offer.currency),
      ...hostSizes.map((size) => (priceOf(size) as StripeMeteredPrice).currency),
    ])
    const meterOf = async (size: HostSize): Promise<RuntimeMeter> => {
      const price = priceOf(size) as StripeMeteredPrice
      const meter = await request<StripeMeter>(
        'GET',
        `/v1/billing/meters/${encodeURIComponent(String(price.recurring?.meter))}`,
      )
      return {
        priceId: price.id,
        eventName: meter.event_name,
        customerKey: meter.customer_mapping.event_payload_key,
        valueKey: meter.value_settings.event_payload_key,
      }
    }
    const pricePerHourBySize = (size: HostSize) => pricePerHourOf(priceOf(size) as StripeMeteredPrice)
    runtime = {
      offer: {
        includedHours,
        trialDays: runtimeTrialDays,
        pricePerHour: {
          small: pricePerHourBySize('small'),
          medium: pricePerHourBySize('medium'),
          large: pricePerHourBySize('large'),
        },
        currency: (priceOf('small') as StripeMeteredPrice).currency,
      },
      meters: { small: await meterOf('small'), medium: await meterOf('medium'), large: await meterOf('large') },
    }
    return runtime
  }
  return {
    offersOf,
    runtimeOfferOf: async () => (await runtimeOf()).offer,
    createUsageSubscription: async ({ workspaceId, customerId, paymentMethodOfSubscription, idempotencyKey }) => {
      const { meters } = await runtimeOf()
      const paidWith = await request<{ default_payment_method: string | null }>(
        'GET',
        `/v1/subscriptions/${encodeURIComponent(paymentMethodOfSubscription)}`,
      )
      return (
        await request<{ id: string }>(
          'POST',
          '/v1/subscriptions',
          {
            customer: customerId,
            items: hostSizes.map((size) => ({ price: meters[size].priceId })),
            metadata: { workspace_id: workspaceId, purpose: usageSubscriptionPurpose },
            default_payment_method: paidWith.default_payment_method,
            billing_cycle_anchor_config: { day_of_month: 1, hour: 0, minute: 0, second: 0 },
            proration_behavior: 'none',
            automatic_tax: { enabled: true },
          },
          idempotencyKey,
        )
      ).id
    },
    reportRuntimeUsage: async ({ customerId, size, seconds, at, identifier }) => {
      const meter = (await runtimeOf()).meters[size]
      await request(
        'POST',
        '/v1/billing/meter_events',
        {
          event_name: meter.eventName,
          identifier,
          timestamp: Math.floor(at.getTime() / 1000),
          payload: { [meter.customerKey]: customerId, [meter.valueKey]: String(seconds) },
        },
        undefined,
        () => new MeterEventRefused(),
      )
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
    purchaseSeats: async ({ subscriptionId, seats, seatsAfter, purchasedAt, proratedFrom, idempotencyKey }) => {
      const subscription = await retrieveSubscription(subscriptionId)
      if (subscription.status === 'trialing') await setTrialSeats(subscriptionId, seatsAfter, `${idempotencyKey}-trial`)
      else if (!isAlreadySentInTrial(subscription, purchasedAt, seatsAfter)) {
        const chargedFrom = chargedFromOf(subscription, proratedFrom)
        await setQuantity(subscriptionId, seatsAfter - seats, { proration_behavior: 'none' }, `${idempotencyKey}-base`)
        await setQuantity(
          subscriptionId,
          seatsAfter,
          {
            proration_behavior: 'always_invoice',
            proration_date: Math.floor(chargedFrom.getTime() / 1000),
            payment_behavior: 'allow_incomplete',
            invoice_settings: { description: seatPurchaseNoteOf({ seats, seatsAfter, proratedFrom: chargedFrom }) },
          },
          idempotencyKey,
        )
      }
      await clearInvoiceNote(subscriptionId, `${idempotencyKey}-note-cleared`)
    },
    setSeatsAtRenewal: async ({ subscriptionId, seats }) => {
      if ((await retrieveSubscription(subscriptionId)).status === 'trialing') await setTrialSeats(subscriptionId, seats)
      else await setQuantity(subscriptionId, seats, { proration_behavior: 'none' })
      await clearInvoiceNote(subscriptionId)
    },
    cancelSubscription: async ({ subscriptionId, refund, invoiceNow = false }) => {
      const subscription = await retrieveSubscription(subscriptionId)
      if (subscription.status !== 'canceled')
        await request(
          'DELETE',
          `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
          invoiceNow ? { invoice_now: true } : {},
        )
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
