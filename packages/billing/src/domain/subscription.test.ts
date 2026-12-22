import { expect, test } from 'bun:test'
import { hasSettledLastInvoice, hasUnpaidFailedInvoice, type ProviderInvoice } from './subscription.ts'

const withInvoice = (status: ProviderInvoice['status'], attemptCount: number) => ({
  latestInvoice: { id: 'in_1', status, amountDue: 1200, currency: 'usd', attemptCount },
})

test('an invoice whose payment failed stays unpaid until it is paid or voided, while a final invoice not yet charged has not failed', () => {
  expect(hasUnpaidFailedInvoice(withInvoice('open', 1))).toBe(true)
  expect(hasUnpaidFailedInvoice(withInvoice('uncollectible', 3))).toBe(true)
  expect(hasUnpaidFailedInvoice(withInvoice('open', 0))).toBe(false)
  expect(hasUnpaidFailedInvoice(withInvoice('paid', 2))).toBe(false)
  expect(hasUnpaidFailedInvoice({ latestInvoice: null })).toBe(false)
})

test('only a paid or voided last invoice settles a subscription that ended unpaid', () => {
  expect(hasSettledLastInvoice(withInvoice('paid', 2))).toBe(true)
  expect(hasSettledLastInvoice(withInvoice('void', 1))).toBe(true)
  expect(hasSettledLastInvoice({ latestInvoice: null })).toBe(true)
  expect(hasSettledLastInvoice(withInvoice('open', 0))).toBe(false)
  expect(hasSettledLastInvoice(withInvoice('open', 1))).toBe(false)
  expect(hasSettledLastInvoice(withInvoice('uncollectible', 3))).toBe(false)
})
