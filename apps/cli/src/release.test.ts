import { expect, test } from 'bun:test'
import { isNewerVersion, isStableVersion } from './release.ts'

test.each([
  ['1.4.0', '1.3.9', true],
  ['1.10.0', '1.9.0', true],
  ['2.0.0', '1.99.99', true],
  ['1.3.1', '1.3.0', true],
  ['1.3.0', '1.3.0', false],
  ['1.2.9', '1.3.0', false],
  ['1.4.0-rc.1', '1.3.0', false],
  ['1.4.0', 'dev', false],
  ['v1.4.0', '1.3.0', false],
])('%p is newer than %p: %p', (candidate, current, isNewer) => {
  expect(isNewerVersion(candidate, current)).toBe(isNewer)
})

test('only plain major.minor.patch versions are stable', () => {
  expect(isStableVersion('1.4.0')).toBe(true)
  for (const version of ['1.4', '1.4.0-rc.1', 'latest', '1.4.0 ', '../1.4.0'])
    expect(isStableVersion(version)).toBe(false)
})
