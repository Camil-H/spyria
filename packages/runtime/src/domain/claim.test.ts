import { expect, test } from 'bun:test'
import {
  claimCodeAlphabet,
  claimLifetimeMilliseconds,
  claimRefusal,
  isClaimExpired,
  newClaimCode,
  newSecretToken,
} from './claim.ts'

test('a claim code has 8 characters from an alphabet without look-alikes', () => {
  expect(claimCodeAlphabet).not.toMatch(/[01ILO]/)
  const codes = Array.from({ length: 2000 }, newClaimCode)
  for (const code of codes) expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
  expect(new Set(codes).size).toBe(codes.length)
  expect(new Set(codes.join(''))).toEqual(new Set(claimCodeAlphabet))
})

test('a claim code lives 15 minutes', () => {
  const createdAt = Date.parse('2026-10-05T10:00:00Z')
  const expiresAt = createdAt + claimLifetimeMilliseconds
  expect(isClaimExpired(expiresAt, expiresAt - 1)).toBe(false)
  expect(isClaimExpired(expiresAt, expiresAt)).toBe(true)
})

test('a claim is refused for a removed host first, saying whether its runtimes go too, then a used code, then an expired one', () => {
  const now = Date.parse('2026-10-05T10:00:00Z')
  const fresh = { removedAt: null, deleteRuntimesOnRemoval: false, claimed: false, claimExpiresAt: now + 1 }
  expect(claimRefusal(fresh, now)).toBeUndefined()
  expect(claimRefusal({ ...fresh, claimExpiresAt: now }, now)?.message).toBe('This code has expired')
  expect(claimRefusal({ ...fresh, claimed: true, claimExpiresAt: now }, now)?.message).toBe(
    'This code was already used',
  )
  expect(claimRefusal({ ...fresh, removedAt: now, claimed: true, claimExpiresAt: now }, now)?.code).toBe('host_removed')
  expect(claimRefusal({ ...fresh, removedAt: now, deleteRuntimesOnRemoval: true }, now)?.code).toBe(
    'host_removed_with_runtimes',
  )
})

test('a host token or runtime API key carries 256 random bits in base64url', () => {
  const tokens = Array.from({ length: 100 }, newSecretToken)
  for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(new Set(tokens).size).toBe(100)
})
