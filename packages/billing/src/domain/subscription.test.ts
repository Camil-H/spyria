import { expect, test } from 'bun:test'
import { hasSettledLastInvoice, type ProviderInvoice } from './subscription.ts'

const withInvoice = (status: ProviderInvoice['status'], attemptCount: number) => ({
  latestInvoice: { id: 'in_1', status, amountDue: 1200, currency: 'usd', attemptCount },
})

test('only a paid or voided last invoice settles a subscription that ended, whether or not it was ever charged', () => {
  expect(hasSettledLastInvoice(withInvoice('paid', 2))).toBe(true)
  expect(hasSettledLastInvoice(withInvoice('void', 1))).toBe(true)
  expect(hasSettledLastInvoice({ latestInvoice: null })).toBe(true)
  expect(hasSettledLastInvoice(withInvoice('draft', 0))).toBe(false)
  expect(hasSettledLastInvoice(withInvoice('open', 0))).toBe(false)
  expect(hasSettledLastInvoice(withInvoice('open', 1))).toBe(false)
  expect(hasSettledLastInvoice(withInvoice('uncollectible', 0))).toBe(false)
  expect(hasSettledLastInvoice(withInvoice('uncollectible', 3))).toBe(false)
})
