import { expect, test } from 'bun:test'
import { billingOf, billingRefusalOf } from './billing.ts'

test('billing is off unless the instance setting turns it on with stripe', () => {
  expect(billingOf(undefined)).toBe('off')
  expect(billingOf('  ')).toBe('off')
  expect(billingOf('off')).toBe('off')
  expect(billingOf(' stripe ')).toBe('stripe')
  expect(() => billingOf('paddle')).toThrow('SPYRIA_BILLING must be off or stripe, not paddle')
})

test('billing with stripe needs an instance serving several organizations', () => {
  expect(billingRefusalOf('stripe', false)).toBe(
    'SPYRIA_BILLING=stripe sells a plan to each organization of an instance serving several: set SPYRIA_ORGANIZATIONS=several, or turn billing off',
  )
  expect(billingRefusalOf('stripe', true)).toBeUndefined()
  expect(billingRefusalOf('off', false)).toBeUndefined()
})
