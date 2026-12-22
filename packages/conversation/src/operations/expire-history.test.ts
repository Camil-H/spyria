import { expect, test } from 'bun:test'
import type { ExpiringHistoryTransactor } from '../contracts/history.ts'
import { historyRunIntervalMilliseconds } from '../domain/history.ts'
import { expireHistory } from './expire-history.ts'

const before = new Date('2026-09-15T00:00:00.000Z')

const historyOf = ({
  expiredMessages,
  expiredAgentEvents,
  cutoff = before,
}: {
  expiredMessages: number
  expiredAgentEvents: number
  cutoff?: Date | null
}) => {
  const calls: string[] = []
  let messagesLeft = expiredMessages
  let agentEventsLeft = expiredAgentEvents
  const transactor: ExpiringHistoryTransactor = {
    run: (work) =>
      work({
        keepHistoryAfterBillingChange: async () => {
          calls.push('kept history after a billing change')
        },
        deleteExpiredMessages: async (limit) => {
          const messages = Math.min(limit, messagesLeft)
          messagesLeft -= messages
          calls.push(`messages ${messages}`)
          return { before: cutoff, messages, attachments: messages * 2 }
        },
        deleteExpiredAgentEvents: async (limit) => {
          const deleted = Math.min(limit, agentEventsLeft)
          agentEventsLeft -= deleted
          calls.push(`agent events ${deleted}`)
          return deleted
        },
        recordExpired: async (expired) => {
          calls.push(`recorded ${JSON.stringify(expired)}`)
        },
        scheduleNextRun: async (delayMilliseconds) => {
          calls.push(`next run in ${delayMilliseconds}`)
        },
      }),
  }
  return { transactor, calls }
}

test('a run first keeps history over a billing change, deletes in batches until one comes back short, records what it deleted once, and runs again tomorrow', async () => {
  const { transactor, calls } = historyOf({ expiredMessages: 5, expiredAgentEvents: 4 })
  expect(await expireHistory({ transactor }, 2)).toEqual({ messages: 5, attachments: 10, agentEvents: 4 })
  expect(calls).toEqual([
    'kept history after a billing change',
    'messages 2',
    'messages 2',
    'messages 1',
    'agent events 2',
    'agent events 2',
    'agent events 0',
    `recorded ${JSON.stringify({ messages: 5, attachments: 10, agentEvents: 4, before })}`,
    `next run in ${historyRunIntervalMilliseconds}`,
  ])
})

test('a run that deletes only agent events records it', async () => {
  const { transactor, calls } = historyOf({ expiredMessages: 0, expiredAgentEvents: 3 })
  await expireHistory({ transactor }, 2)
  expect(calls.at(-2)).toBe(`recorded ${JSON.stringify({ messages: 0, attachments: 0, agentEvents: 3, before })}`)
})

test.each([
  ['nothing expired', { expiredMessages: 0, expiredAgentEvents: 0 }],
  ['a workspace without a period, or suspended', { expiredMessages: 0, expiredAgentEvents: 0, cutoff: null }],
])('a run with %s records nothing and still runs again tomorrow', async (_, history) => {
  const { transactor, calls } = historyOf(history)
  await expireHistory({ transactor }, 2)
  expect(calls).toEqual([
    'kept history after a billing change',
    'messages 0',
    'agent events 0',
    `next run in ${historyRunIntervalMilliseconds}`,
  ])
})
