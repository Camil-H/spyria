import { expect, test } from 'bun:test'
import {
  BillingProviderFailed,
  MeterEventRefused,
  PricesInSeveralCurrencies,
  PricesWithoutUnitAmount,
} from '../domain/errors.ts'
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

const rejectionOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  )

const meterEventWith = (status: number) =>
  rejectionOf(
    providerAnswering(status).reportRuntimeUsage({
      customerId: 'cus_1',
      size: 'small',
      seconds: 60,
      at: new Date(),
      identifier: 'usage-1',
    }),
  )

test('a meter event Stripe rejects as invalid is a refusal it did not count, while a failure that may have counted is not', async () => {
  expect(await meterEventWith(400)).toBeInstanceOf(MeterEventRefused)
  expect(await meterEventWith(404)).toBeInstanceOf(MeterEventRefused)
  for (const status of [409, 429, 500, 503]) {
    const error = await meterEventWith(status)
    expect(error).toBeInstanceOf(BillingProviderFailed)
    expect(error).not.toBeInstanceOf(MeterEventRefused)
  }
  expect(await meterEventWith(200)).toBeUndefined()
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
  const tiered = await rejectionOf(
    providerAnswering(200, { unitAmountDecimalOf: (size) => (size === 'medium' ? null : '1') }).runtimeOfferOf(),
  )
  expect(tiered).toBeInstanceOf(PricesWithoutUnitAmount)
  expect((tiered as Error).message).toContain('runtime_medium')
  const tieredSeat = await rejectionOf(providerAnswering(200, { teamUnitAmount: null }).offersOf())
  expect(tieredSeat).toBeInstanceOf(PricesWithoutUnitAmount)
  expect((tieredSeat as Error).message).toContain('team_monthly, team_yearly')
})

test('Team and runtime hour prices in several currencies are refused', async () => {
  const mixed = await rejectionOf(
    providerAnswering(200, { runtimeCurrencyOf: (size) => (size === 'large' ? 'eur' : 'usd') }).runtimeOfferOf(),
  )
  expect(mixed).toBeInstanceOf(PricesInSeveralCurrencies)
  expect((mixed as Error).message).toContain('usd, eur')
  expect((await providerAnswering(200).runtimeOfferOf()).currency).toBe('usd')
})
