import { expect, test } from 'bun:test'
import { guestEmailCodeHashOf, newGuestEmailCode } from './guest-email-codes.ts'

test('a sign-in code is 8 digits and varies from one request to the next', () => {
  const codes = Array.from({ length: 200 }, newGuestEmailCode)
  expect(codes.every((code) => /^\d{8}$/.test(code))).toBe(true)
  expect(new Set(codes).size).toBeGreaterThan(190)
})

test("a code is kept as a hash keyed by the server's secret and bound to its address", () => {
  const hash = guestEmailCodeHashOf('server-secret', 'gus@gmail.com', '01234567')
  expect(hash).toMatch(/^[0-9a-f]{64}$/)
  expect(hash).not.toContain('01234567')
  expect(guestEmailCodeHashOf('server-secret', 'gus@gmail.com', '01234567')).toBe(hash)
  expect(guestEmailCodeHashOf('another-secret', 'gus@gmail.com', '01234567')).not.toBe(hash)
  expect(guestEmailCodeHashOf('server-secret', 'eve@gmail.com', '01234567')).not.toBe(hash)
  expect(guestEmailCodeHashOf('server-secret', 'gus@gmail.com', '01234568')).not.toBe(hash)
})
