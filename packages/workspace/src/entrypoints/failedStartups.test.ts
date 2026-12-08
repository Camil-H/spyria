import { expect, test } from 'bun:test'
import { forgetFailedStartups, reloadAfterFailedStartup } from './failedStartups.ts'

const storageWith = (items: Map<string, string>) => () => ({
  getItem: (key: string) => items.get(key) ?? null,
  setItem: (key: string, value: string) => void items.set(key, value),
  removeItem: (key: string) => void items.delete(key),
})

const middle = () => 0.5

const failedStartupIn = async (items: Map<string, string>, serverAnswers: boolean[]) => {
  const waits: number[] = []
  let reloads = 0
  const reloadWhenServerAnswers = reloadAfterFailedStartup({
    isServerUp: async () => serverAnswers.shift() ?? true,
    storageOf: storageWith(items),
    wait: async (milliseconds) => waits.push(milliseconds),
    reload: () => {
      reloads++
    },
    random: middle,
  })
  await reloadWhenServerAnswers?.()
  return { waits, reloads }
}

test('each failed startup in a tab waits longer before reloading than the one before it', async () => {
  const items = new Map<string, string>()
  expect([
    await failedStartupIn(items, []),
    await failedStartupIn(items, []),
    await failedStartupIn(items, []),
  ]).toEqual([
    { waits: [1000], reloads: 1 },
    { waits: [2000], reloads: 1 },
    { waits: [4000], reloads: 1 },
  ])
})

test('a startup keeps waiting longer between checks until the server answers, then reloads once', async () => {
  expect(await failedStartupIn(new Map(), [false, false, true])).toEqual({ waits: [1000, 2000, 4000], reloads: 1 })
})

test('an opened Spyria starts the wait again from a second', async () => {
  const items = new Map<string, string>()
  await failedStartupIn(items, [])
  await failedStartupIn(items, [])
  forgetFailedStartups(storageWith(items))
  expect(items.size).toBe(0)
  expect(await failedStartupIn(items, [])).toEqual({ waits: [1000], reloads: 1 })
})

test('a tab that cannot store the count of failed startups never reloads by itself', () => {
  const blocked = () => {
    throw new DOMException('Site data is blocked', 'SecurityError')
  }
  const isServerUp = async () => true
  expect(reloadAfterFailedStartup({ isServerUp, storageOf: blocked })).toBeUndefined()
  expect(
    reloadAfterFailedStartup({ isServerUp, storageOf: () => ({ ...storageWith(new Map())(), setItem: blocked }) }),
  ).toBeUndefined()
  expect(() => forgetFailedStartups(blocked)).not.toThrow()
})
