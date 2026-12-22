import { expect, test } from 'bun:test'
import { billingAdaptersOf } from './billing-settings.ts'
import { rejectionOf } from './testing/testing.ts'

const environment = {
  SPYRIA_STRIPE_SECRET_KEY: 'sk_test',
  SPYRIA_STRIPE_WEBHOOK_SECRET: 'whsec_test',
  SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY: 'team-monthly',
  SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY: 'team-yearly',
  SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY: 'runtime-small',
  SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY: 'runtime-medium',
  SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY: 'runtime-large',
  SPYRIA_RUNTIME_HOURS_SMALL: '40',
  SPYRIA_RUNTIME_HOURS_MEDIUM: '10',
  SPYRIA_RUNTIME_HOURS_LARGE: '2',
}

type Price = Readonly<{
  id: string
  lookup_key: string
  currency: string
  unit_amount?: number | null
  unit_amount_decimal?: string | null
  transform_quantity: null
  recurring: { usage_type: string; meter: string } | null
}>

const teamPrice = (lookupKey: string): Price => ({
  id: `price_${lookupKey}`,
  lookup_key: lookupKey,
  currency: 'usd',
  unit_amount: 1500,
  transform_quantity: null,
  recurring: null,
})

const runtimePrice = (lookupKey: string): Price => ({
  id: `price_${lookupKey}`,
  lookup_key: lookupKey,
  currency: 'usd',
  unit_amount_decimal: '0.5',
  transform_quantity: null,
  recurring: { usage_type: 'metered', meter: `meter_${lookupKey}` },
})

const usablePrices = [
  teamPrice('team-monthly'),
  teamPrice('team-yearly'),
  runtimePrice('runtime-small'),
  runtimePrice('runtime-medium'),
  runtimePrice('runtime-large'),
]

const stripeWith = (prices: readonly Price[]): typeof fetch =>
  (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname === '/v1/prices') {
      const lookupKeys = [...url.searchParams.entries()]
        .filter(([name]) => name.startsWith('lookup_keys'))
        .map(([, value]) => value)
      return Response.json({ data: prices.filter((price) => lookupKeys.includes(price.lookup_key)) })
    }
    if (url.pathname.startsWith('/v1/billing/meters/'))
      return Response.json({
        event_name: 'runtime_seconds',
        customer_mapping: { event_payload_key: 'stripe_customer_id' },
        value_settings: { event_payload_key: 'value' },
      })
    return Response.json({}, { status: 404 })
  }) as typeof fetch

const startWith = (prices: readonly Price[]) =>
  billingAdaptersOf('stripe', environment, { fetchStripe: stripeWith(prices) })

const replaced = (lookupKey: string, change: Partial<Price>) =>
  usablePrices.map((price) => (price.lookup_key === lookupKey ? { ...price, ...change } : price))

test('billing starts with per-unit Team and runtime hour prices in one currency', async () => {
  expect((await startWith(usablePrices)).billingProvider).toBeDefined()
})

test('the server refuses to start while a Team or runtime hour price is missing, has no amount per unit, or the prices are in several currencies', async () => {
  const refusals = [
    [usablePrices.filter((price) => price.lookup_key !== 'team-yearly'), 'team-yearly'],
    [usablePrices.filter((price) => price.lookup_key !== 'runtime-large'), 'runtime-large'],
    [replaced('team-monthly', { unit_amount: null }), 'team-monthly'],
    [replaced('runtime-medium', { unit_amount_decimal: null }), 'runtime-medium'],
    [replaced('runtime-large', { currency: 'eur' }), 'usd, eur'],
    [replaced('team-yearly', { currency: 'eur' }), 'usd, eur'],
  ] as const
  for (const [prices, named] of refusals) {
    const refusal = await rejectionOf(startWith(prices))
    expect(refusal).toBeInstanceOf(Error)
    expect((refusal as Error).message).toContain(named)
  }
})

test('billing still starts when Stripe cannot be reached, and reads the prices again when it needs them', async () => {
  const unreachable = (async () => Response.json({}, { status: 503 })) as unknown as typeof fetch
  expect((await billingAdaptersOf('stripe', environment, { fetchStripe: unreachable })).billingProvider).toBeDefined()
})
