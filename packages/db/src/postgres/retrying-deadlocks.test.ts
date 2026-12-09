import { expect, test } from 'bun:test'
import { retryingDeadlocks } from './retrying-deadlocks.ts'

const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' })
const wrappedDeadlock = Object.assign(new Error('Failed query'), { cause: deadlock })

const failingFirst = (errors: unknown[]) => {
  let attempts = 0
  const run = async () => {
    const error = errors[attempts++]
    if (error) throw error
    return 'done'
  }
  return { run, attemptsMade: () => attempts }
}

test('a deadlock, bare or wrapped by the query builder, is retried until the work succeeds', async () => {
  const work = failingFirst([deadlock, wrappedDeadlock])
  expect(await retryingDeadlocks(work.run)).toBe('done')
  expect(work.attemptsMade()).toBe(3)
})

test('another error is not retried, and a deadlock stops being retried after the fifth attempt', async () => {
  const otherFailure = new Error('relation does not exist')
  const failingOnce = failingFirst([otherFailure])
  expect(await retryingDeadlocks(failingOnce.run).catch((error: unknown) => error)).toBe(otherFailure)
  expect(failingOnce.attemptsMade()).toBe(1)

  const alwaysDeadlocked = failingFirst(Array(6).fill(deadlock))
  expect(await retryingDeadlocks(alwaysDeadlocked.run).catch((error: unknown) => error)).toBe(deadlock)
  expect(alwaysDeadlocked.attemptsMade()).toBe(5)
})
