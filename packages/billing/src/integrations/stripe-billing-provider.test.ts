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

type SentUpdate = Readonly<{ form: Record<string, string>; idempotencyKey: string | null }>

const stripeWithSubscription = ({
  quantity,
  trialEnd,
  failingKeys = new Set<string>(),
}: {
  quantity: number
  trialEnd: Date | null
  failingKeys?: Set<string>
}) => {
  const sent: SentUpdate[] = []
  let currentQuantity = quantity
  const fetchStripe = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'GET')
      return Response.json({
        id: 'sub_1',
        trial_end: trialEnd === null ? null : Math.floor(trialEnd.getTime() / 1000),
        items: { data: [{ id: 'si_1', quantity: currentQuantity }] },
      })
    const idempotencyKey = new Headers(init?.headers).get('idempotency-key')
    const form = Object.fromEntries(new URLSearchParams(String(init?.body)))
    sent.push({ form, idempotencyKey })
    if (idempotencyKey && failingKeys.has(idempotencyKey)) return Response.json({}, { status: 500 })
    if (form['items[0][quantity]']) currentQuantity = Number(form['items[0][quantity]'])
    return Response.json({})
  }) as typeof fetch
  const provider = createStripeBillingProvider(
    {
      secretKey: 'sk_test_fake',
      lookupKeys: { 'team-monthly': 'team_monthly', 'team-yearly': 'team_yearly' },
      runtimeLookupKeys: { small: 'runtime_small', medium: 'runtime_medium', large: 'runtime_large' },
      includedHours: { small: 30, medium: 12, large: 3 },
      runtimeTrialDays: 7,
    },
    { fetchStripe },
  )
  return { provider, sent }
}

const purchaseOn = (purchasedAt: string) => ({
  subscriptionId: 'sub_1',
  seats: 1,
  seatsAfter: 3,
  purchasedAt: new Date(purchasedAt),
  proratedFrom: new Date('2026-12-25T00:00:00Z'),
  idempotencyKey: 'purchase-a',
})

test('a seat bought after the trial is invoiced with a memo naming the seats added, then the memo is cleared for later invoices', async () => {
  const { provider, sent } = stripeWithSubscription({ quantity: 2, trialEnd: new Date('2026-12-01T00:00:00Z') })
  await provider.purchaseSeats(purchaseOn('2026-12-25T10:00:00Z'))
  expect(sent).toEqual([
    {
      idempotencyKey: 'purchase-a',
      form: {
        'items[0][id]': 'si_1',
        'items[0][quantity]': '3',
        proration_behavior: 'always_invoice',
        proration_date: String(Date.parse('2026-12-25T00:00:00Z') / 1000),
        payment_behavior: 'allow_incomplete',
        'invoice_settings[description]':
          '1 seat added on Dec 25, 2026, bringing the workspace to 3 seats. This invoice charges the added seat from that day until the next renewal.',
      },
    },
    { idempotencyKey: 'purchase-a-memo-cleared', form: { 'invoice_settings[description]': '' } },
  ])
})

test('a seat bought during the trial says so on its invoice, even when sent after the trial ended', async () => {
  const trialMemo =
    'Free trial: the workspace now has 3 seats. Nothing is charged until the trial ends, then each seat is billed.'
  for (const trialEnd of [new Date('2026-12-31T00:00:00Z'), new Date('2026-12-26T00:00:00Z')]) {
    const { provider, sent } = stripeWithSubscription({ quantity: 2, trialEnd })
    await provider.purchaseSeats(purchaseOn('2026-12-25T10:00:00Z'))
    expect(sent.map(({ form }) => form['invoice_settings[description]'])).toEqual([trialMemo, ''])
  }
})

test('a purchase sent again after its memo failed to clear sends the same update under the same key, then clears the memo', async () => {
  const failingKeys = new Set(['purchase-a-memo-cleared'])
  const { provider, sent } = stripeWithSubscription({
    quantity: 2,
    trialEnd: new Date('2026-12-01T00:00:00Z'),
    failingKeys,
  })
  await expect(provider.purchaseSeats(purchaseOn('2026-12-25T10:00:00Z'))).rejects.toBeInstanceOf(BillingProviderFailed)
  failingKeys.clear()
  await provider.purchaseSeats(purchaseOn('2026-12-25T10:00:00Z'))
  expect(sent.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
    'purchase-a',
    'purchase-a-memo-cleared',
    'purchase-a',
    'purchase-a-memo-cleared',
  ])
  expect(sent[2]).toEqual(sent[0])
})

test('the seats a purchase stands on are set first without a charge or a memo when Stripe does not have them yet', async () => {
  const { provider, sent } = stripeWithSubscription({ quantity: 1, trialEnd: null })
  await provider.purchaseSeats(purchaseOn('2026-12-25T10:00:00Z'))
  expect(sent[0]).toEqual({
    idempotencyKey: 'purchase-a-base',
    form: { 'items[0][id]': 'si_1', 'items[0][quantity]': '2', proration_behavior: 'none' },
  })
  expect(sent.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
    'purchase-a-base',
    'purchase-a',
    'purchase-a-memo-cleared',
  ])
})
