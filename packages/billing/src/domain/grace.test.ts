import { expect, test } from 'bun:test'
import { graceEndOf, isGraceOver } from './grace.ts'

test('a failed payment leaves 72 hours before the subscription is canceled', () => {
  const failedAt = new Date('2026-12-21T10:00:00Z')
  expect(graceEndOf(failedAt)).toEqual(new Date('2026-12-24T10:00:00Z'))
  expect(isGraceOver(graceEndOf(failedAt), new Date('2026-12-24T09:59:59Z'))).toBe(false)
  expect(isGraceOver(graceEndOf(failedAt), new Date('2026-12-24T10:00:00Z'))).toBe(true)
  expect(isGraceOver(null, new Date('2030-01-01T00:00:00Z'))).toBe(false)
})
