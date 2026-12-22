import { expect, test } from 'bun:test'
import { BillingProviderFailed, MeterEventRefused } from '../domain/errors.ts'
import { createStripeBillingProvider } from './stripe-billing-provider.ts'

const sizes = ['small', 'medium', 'large'] as const
const lookupKeyOf = (size: string) => `runtime_${size}`

const stripeAnswering = (meterEventStatus: number, unitAmountDecimal = '1'): typeof fetch =>
  (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/prices')
      return Response.json({
        data: sizes.map((size) => ({
          id: `price_${size}`,
          lookup_key: lookupKeyOf(size),
          currency: 'usd',
          unit_amount_decimal: unitAmountDecimal,
          transform_quantity: null,
          recurring: { usage_type: 'metered', meter: `meter_${size}` },
        })),
      })
    if (url.pathname.startsWith('/v1/billing/meters/'))
      return Response.json({
        event_name: 'runtime_seconds',
        customer_mapping: { event_payload_key: 'stripe_customer_id' },
        value_settings: { event_payload_key: 'value' },
      })
    return Response.json({}, { status: meterEventStatus })
  }) as typeof fetch

const providerAnswering = (status: number, unitAmountDecimal?: string) =>
  createStripeBillingProvider(
    {
      secretKey: 'sk_test_fake',
      lookupKeys: { 'team-monthly': 'team_monthly', 'team-yearly': 'team_yearly' },
      runtimeLookupKeys: { small: lookupKeyOf('small'), medium: lookupKeyOf('medium'), large: lookupKeyOf('large') },
      includedHours: { small: 30, medium: 12, large: 3 },
      runtimeTrialDays: 7,
    },
    { fetchStripe: stripeAnswering(status, unitAmountDecimal) },
  )

const meterEventWith = (status: number) =>
  providerAnswering(status)
    .reportRuntimeUsage({ customerId: 'cus_1', size: 'small', seconds: 60, at: new Date(), identifier: 'usage-1' })
    .then(
      () => undefined,
      (error: unknown) => error,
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
  expect((await providerAnswering(200, '0.0139').runtimeOfferOf()).pricePerHour).toEqual({
    small: 50,
    medium: 50,
    large: 50,
  })
})
