import { expect, test } from 'bun:test'
import { billingOf, billingRefusalOf, enterpriseUrlOf } from './billing.ts'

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

test('the Enterprise link is an https URL or a mailto address, or none', () => {
  expect(enterpriseUrlOf(undefined)).toBeUndefined()
  expect(enterpriseUrlOf(' ')).toBeUndefined()
  expect(enterpriseUrlOf(' https://example.com/enterprise ')).toBe('https://example.com/enterprise')
  expect(enterpriseUrlOf('mailto:sales@example.com')).toBe('mailto:sales@example.com')
  for (const refused of [
    'http://example.com',
    'javascript:alert(1)',
    'mailto:sales',
    'mailto:sales@',
    'https://',
    'https://exa mple.com',
    'example.com',
  ])
    expect(() => enterpriseUrlOf(refused)).toThrow(
      'SPYRIA_ENTERPRISE_URL must be an https URL or a mailto: address, such as mailto:sales@example.com',
    )
})
