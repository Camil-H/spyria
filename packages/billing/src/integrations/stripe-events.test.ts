import { expect, test } from 'bun:test'
import { stripeFormOf } from './stripe-billing-provider.ts'
import { createStripeEventVerifier, stripeSignatureOf } from './stripe-events.ts'

const secret = 'whsec_unit_test'
const now = 1_800_000_000
const verifier = createStripeEventVerifier(secret, () => now)
const bodyOf = (object: unknown) => JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object } })
const refusalOf = async (promise: Promise<unknown>) => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('The event was accepted')
}

test('a body signed with the secret within 5 minutes is read, with the subscription of a subscription, a checkout or an invoice', async () => {
  const objects = [
    { object: 'subscription', id: 'sub_1' },
    { object: 'checkout.session', id: 'cs_1', subscription: 'sub_1' },
    { object: 'invoice', id: 'in_1', parent: { subscription_details: { subscription: 'sub_1' } } },
  ]
  for (const object of objects) {
    const body = bodyOf(object)
    expect(await verifier.eventFrom({ body, signature: await stripeSignatureOf(secret, body, now - 300) })).toEqual({
      id: 'evt_1',
      type: 'invoice.paid',
      subscriptionId: 'sub_1',
    })
  }
  const body = bodyOf({ object: 'customer', id: 'cus_1' })
  expect(
    (await verifier.eventFrom({ body, signature: await stripeSignatureOf(secret, body, now) })).subscriptionId,
  ).toBeNull()
})

test('a body signed with another secret, changed after signing, signed too long ago or unsigned is refused', async () => {
  const body = bodyOf({ object: 'subscription', id: 'sub_1' })
  const signatures = [
    await stripeSignatureOf('whsec_other', body, now),
    await stripeSignatureOf(secret, bodyOf({ object: 'subscription', id: 'sub_2' }), now),
    await stripeSignatureOf(secret, body, now - 301),
    `t=${now}`,
    undefined,
  ]
  for (const signature of signatures)
    expect(await refusalOf(verifier.eventFrom({ body, signature }))).toMatchObject({
      code: 'webhook_signature_not_valid',
    })
})

test('a signature header with several v1 values is accepted when one of them matches', async () => {
  const body = bodyOf({ object: 'subscription', id: 'sub_1' })
  const signature = `${await stripeSignatureOf(secret, body, now)},v1=${'0'.repeat(64)}`
  expect((await verifier.eventFrom({ body, signature })).id).toBe('evt_1')
})

test('Stripe form parameters nest objects and arrays in brackets and leave out missing values', () => {
  expect(
    stripeFormOf({
      mode: 'subscription',
      line_items: [{ price: 'price_1', quantity: 3 }],
      subscription_data: { trial_period_days: 7, metadata: { workspace_id: 'workspace-acme' } },
      customer_update: { address: 'auto', name: undefined },
      discounts: null,
      automatic_tax: { enabled: true },
    }).toString(),
  ).toBe(
    new URLSearchParams([
      ['mode', 'subscription'],
      ['line_items[0][price]', 'price_1'],
      ['line_items[0][quantity]', '3'],
      ['subscription_data[trial_period_days]', '7'],
      ['subscription_data[metadata][workspace_id]', 'workspace-acme'],
      ['customer_update[address]', 'auto'],
      ['automatic_tax[enabled]', 'true'],
    ]).toString(),
  )
})
