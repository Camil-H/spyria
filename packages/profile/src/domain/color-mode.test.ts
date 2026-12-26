import { expect, test } from 'bun:test'
import { colorModeOf, nextColorModeOf } from './color-mode.ts'

test.each([
  ['light', 'light'],
  ['dark', 'dark'],
  ['system', 'system'],
  [null, 'system'],
  ['sepia', 'system'],
] as const)('colorModeOf reads the stored value %p as %p', (storedValue, colorMode) => {
  expect(colorModeOf(storedValue)).toBe(colorMode)
})

test.each([
  ['light', 'dark'],
  ['dark', 'system'],
  ['system', 'light'],
] as const)('nextColorModeOf goes from %p to %p', (colorMode, next) => {
  expect(nextColorModeOf(colorMode)).toBe(next)
})
