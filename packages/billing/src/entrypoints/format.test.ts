import { expect, test } from 'bun:test'
import { majorUnitsOf, minorUnitsOf, smallestAmountOf } from './format.ts'

test('amounts move between major and minor units by the decimals Stripe uses for each currency', () => {
  expect(majorUnitsOf(1050, 'usd')).toBe(10.5)
  expect(minorUnitsOf('10.5', 'usd')).toBe(1050)
  expect(majorUnitsOf(10000, 'jpy')).toBe(10000)
  expect(minorUnitsOf('10000', 'jpy')).toBe(10000)
  expect(majorUnitsOf(1500, 'kwd')).toBe(1.5)
  expect(minorUnitsOf('1.5', 'kwd')).toBe(1500)
  expect([smallestAmountOf('usd'), smallestAmountOf('jpy'), smallestAmountOf('kwd')]).toEqual([0.01, 1, 0.001])
  expect(majorUnitsOf(150000, 'isk')).toBe(1500)
  expect(minorUnitsOf('5000', 'ugx')).toBe(500000)
})
