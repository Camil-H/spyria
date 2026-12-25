import { expect, test } from 'bun:test'
import type { BillingProvider } from '../contracts/billing-provider.ts'
import {
  BillingProviderFailed,
  MeterEventRefused,
  PricesInSeveralCurrencies,
  PricesWithoutUnitAmount,
} from '../domain/errors.ts'
import { seatPurchaseNoteOf, trialSeatsNoteOf } from '../domain/seats.ts'
import { createStripeBillingProvider } from './stripe-billing-provider.ts'

const sizes = ['small', 'medium', 'large'] as const
const lookupKeyOf = (size: string) => `runtime_${size}`

type StripePrices = Readonly<{
  unitAmountDecimalOf?: (size: string) => string | null
  runtimeCurrencyOf?: (size: string) => string
  teamUnitAmount?: number | null
}>

const stripeAnswering = (
  meterEventStatus: number,
  { unitAmountDecimalOf = () => '1', runtimeCurrencyOf = () => 'usd', teamUnitAmount = 1500 }: StripePrices = {},
): typeof fetch =>
  (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/prices')
      return Response.json({
        data: [
          ...['team_monthly', 'team_yearly'].map((lookupKey) => ({
            id: `price_${lookupKey}`,
            lookup_key: lookupKey,
            currency: 'usd',
            unit_amount: teamUnitAmount,
          })),
          ...sizes.map((size) => ({
            id: `price_${size}`,
            lookup_key: lookupKeyOf(size),
            currency: runtimeCurrencyOf(size),
            unit_amount_decimal: unitAmountDecimalOf(size),
            transform_quantity: null,
            recurring: { usage_type: 'metered', meter: `meter_${size}` },
          })),
        ],
      })
    if (url.pathname.startsWith('/v1/billing/meters/'))
      return Response.json({
        event_name: 'runtime_seconds',
        customer_mapping: { event_payload_key: 'stripe_customer_id' },
        value_settings: { event_payload_key: 'value' },
      })
    return Response.json({}, { status: meterEventStatus })
  }) as typeof fetch

const providerAnswering = (status: number, prices?: StripePrices) =>
  createStripeBillingProvider(
    {
      secretKey: 'sk_test_fake',
      lookupKeys: { 'team-monthly': 'team_monthly', 'team-yearly': 'team_yearly' },
      runtimeLookupKeys: { small: lookupKeyOf('small'), medium: lookupKeyOf('medium'), large: lookupKeyOf('large') },
      includedHours: { small: 30, medium: 12, large: 3 },
      runtimeTrialDays: 7,
    },
    { fetchStripe: stripeAnswering(status, prices) },
  )

const meterEventWith = (status: number) =>
  providerAnswering(status).reportRuntimeUsage({
    customerId: 'cus_1',
    size: 'small',
    seconds: 60,
    at: new Date(),
    identifier: 'usage-1',
  })

test('a meter event Stripe rejects as invalid is a refusal it did not count, while a failure that may have counted is not', async () => {
  await expect(meterEventWith(400)).rejects.toBeInstanceOf(MeterEventRefused)
  await expect(meterEventWith(404)).rejects.toBeInstanceOf(MeterEventRefused)
  for (const status of [409, 429, 500, 503]) {
    const failure = meterEventWith(status)
    await expect(failure).rejects.toBeInstanceOf(BillingProviderFailed)
    await expect(failure).rejects.not.toBeInstanceOf(MeterEventRefused)
  }
  await expect(meterEventWith(200)).resolves.toBeUndefined()
})

test('the hourly price of each host size is a whole number of the smallest unit of the currency', async () => {
  expect((await providerAnswering(200, { unitAmountDecimalOf: () => '0.0139' }).runtimeOfferOf()).pricePerHour).toEqual(
    {
      small: 50,
      medium: 50,
      large: 50,
    },
  )
})

test('a Team or runtime hour price with no amount per unit is refused, naming its lookup key', async () => {
  const tiered = providerAnswering(200, {
    unitAmountDecimalOf: (size) => (size === 'medium' ? null : '1'),
  }).runtimeOfferOf()
  await expect(tiered).rejects.toBeInstanceOf(PricesWithoutUnitAmount)
  await expect(tiered).rejects.toThrow('runtime_medium')
  const tieredSeat = providerAnswering(200, { teamUnitAmount: null }).offersOf()
  await expect(tieredSeat).rejects.toBeInstanceOf(PricesWithoutUnitAmount)
  await expect(tieredSeat).rejects.toThrow('team_monthly, team_yearly')
})

test('Team and runtime hour prices in several currencies are refused', async () => {
  const mixed = providerAnswering(200, {
    runtimeCurrencyOf: (size) => (size === 'large' ? 'eur' : 'usd'),
  }).runtimeOfferOf()
  await expect(mixed).rejects.toBeInstanceOf(PricesInSeveralCurrencies)
  await expect(mixed).rejects.toThrow('usd, eur')
  expect((await providerAnswering(200).runtimeOfferOf()).currency).toBe('usd')
})

const subscriptionPostsOf = async (
  status: string,
  quantity: number,
  send: (provider: BillingProvider) => Promise<void>,
) => {
  const posts: Record<string, string>[] = []
  let current = quantity
  const fetchStripe = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = Object.fromEntries(new URLSearchParams(String(init.body)))
      posts.push(body)
      if (body['items[0][quantity]']) current = Number(body['items[0][quantity]'])
      return Response.json({})
    }
    expect(new URL(String(input)).pathname).toBe('/v1/subscriptions/sub_1')
    return Response.json({ status, items: { data: [{ id: 'si_1', quantity: current }] } })
  }) as typeof fetch
  await send(
    createStripeBillingProvider(
      {
        secretKey: 'sk_test_fake',
        lookupKeys: { 'team-monthly': 'team_monthly', 'team-yearly': 'team_yearly' },
        runtimeLookupKeys: { small: 'runtime_small', medium: 'runtime_medium', large: 'runtime_large' },
        includedHours: { small: 30, medium: 12, large: 3 },
        runtimeTrialDays: 7,
      },
      { fetchStripe },
    ),
  )
  return posts
}

const purchase = { subscriptionId: 'sub_1', seats: 1, seatsAfter: 3, idempotencyKey: 'seat-purchase-1' }
const proratedFrom = new Date('2026-12-25T00:00:00Z')

test('a seat bought after the trial is invoiced with a note naming the seats added and the total, then the note is cleared', async () => {
  const posts = await subscriptionPostsOf('active', 2, (provider) =>
    provider.purchaseSeats({ ...purchase, proratedFrom }),
  )
  expect(posts).toEqual([
    {
      'items[0][id]': 'si_1',
      'items[0][quantity]': '3',
      proration_behavior: 'always_invoice',
      proration_date: String(proratedFrom.getTime() / 1000),
      payment_behavior: 'allow_incomplete',
      'invoice_settings[description]': seatPurchaseNoteOf({ seats: 1, seatsAfter: 3, proratedFrom }),
    },
    { 'invoice_settings[description]': '' },
  ])
})

test('a seat change in the trial sets the seats once, with a note that nothing is charged yet, then clears the note', async () => {
  const posts = await subscriptionPostsOf('trialing', 2, (provider) =>
    provider.purchaseSeats({ ...purchase, proratedFrom }),
  )
  expect(posts).toEqual([
    {
      'items[0][id]': 'si_1',
      'items[0][quantity]': '3',
      proration_behavior: 'none',
      'invoice_settings[description]': trialSeatsNoteOf(3),
    },
    { 'invoice_settings[description]': '' },
  ])
  expect(
    await subscriptionPostsOf('trialing', 2, (provider) =>
      provider.setSeatsAtRenewal({ subscriptionId: 'sub_1', seats: 2 }),
    ),
  ).toEqual([])
})

test('seats kept at the renewal after the trial change the quantity with no invoice and no note', async () => {
  expect(
    await subscriptionPostsOf('active', 3, (provider) =>
      provider.setSeatsAtRenewal({ subscriptionId: 'sub_1', seats: 2 }),
    ),
  ).toEqual([{ 'items[0][id]': 'si_1', 'items[0][quantity]': '2', proration_behavior: 'none' }])
})
