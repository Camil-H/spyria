import { expect, test } from 'bun:test'
import { signedCookieValueOf, verifiedCookieValueOf } from './signed-cookies.ts'

const secret = 's'.repeat(64)
const value = JSON.stringify({ userId: 'member-alice', expiresAt: 1 })

test('a cookie signed with HMAC-SHA-512 opens to its value under the same secret and name', () => {
  const cookie = signedCookieValueOf(secret, 'spyria_account', value)

  expect(cookie.split('.')[1]).toHaveLength(86)
  expect(verifiedCookieValueOf(secret, 'spyria_account', cookie)).toBe(value)
})

test('a cookie is refused when tampered with, signed with another secret, or signed for another cookie name', () => {
  const cookie = signedCookieValueOf(secret, 'spyria_account', value)
  const [payload, signature] = cookie.split('.')

  expect(verifiedCookieValueOf(secret, 'spyria_account', `x${payload}.${signature}`)).toBeUndefined()
  expect(verifiedCookieValueOf(secret, 'spyria_account', `${payload}.${signature}x`)).toBeUndefined()
  expect(verifiedCookieValueOf(secret, 'spyria_account', `${cookie}.extra`)).toBeUndefined()
  expect(verifiedCookieValueOf('o'.repeat(64), 'spyria_account', cookie)).toBeUndefined()
  expect(verifiedCookieValueOf(secret, 'spyria_login', cookie)).toBeUndefined()
  expect(verifiedCookieValueOf(secret, 'spyria_account', undefined)).toBeUndefined()
})
