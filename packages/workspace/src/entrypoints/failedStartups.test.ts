import { expect, test } from 'bun:test'
import { countFailedStartup, forgetFailedStartups } from './failedStartups.ts'

const storageWith = (items: Map<string, string>) => () => ({
  getItem: (key: string) => items.get(key) ?? null,
  setItem: (key: string, value: string) => void items.set(key, value),
  removeItem: (key: string) => void items.delete(key),
})

test('each failed startup in a tab counts the ones before it, and an opened Spyria starts the count again', () => {
  const items = new Map<string, string>()
  expect([1, 2, 3].map(() => countFailedStartup(storageWith(items)))).toEqual([0, 1, 2])
  forgetFailedStartups(storageWith(items))
  expect(items.size).toBe(0)
  expect(countFailedStartup(storageWith(items))).toBe(0)
})

test('a tab that cannot store the count reads as unknown, so nothing reloads it by itself', () => {
  const blocked = () => {
    throw new DOMException('Site data is blocked', 'SecurityError')
  }
  expect(countFailedStartup(blocked)).toBeUndefined()
  expect(countFailedStartup(() => ({ ...storageWith(new Map())(), setItem: blocked }))).toBeUndefined()
  expect(() => forgetFailedStartups(blocked)).not.toThrow()
})
