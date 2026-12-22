import { expect, test } from 'bun:test'
import type { ExpiringHistoryTransactor } from '../contracts/history.ts'
import { expireHistory } from './expire-history.ts'

const before = new Date('2026-09-15T00:00:00.000Z')
const now = Date.parse('2026-12-22T15:30:00.000Z')
const nextMidnight = '2026-12-23T00:01:00.000Z'

const historyOf = ({
  messagesToMark = 0,
  expiredMessages,
  expiredAgentEvents,
  cutoff = before,
}: {
  messagesToMark?: number
  expiredMessages: number
  expiredAgentEvents: number
  cutoff?: Date | null
}) => {
  const calls: string[] = []
  let markLeft = messagesToMark
  let messagesLeft = expiredMessages
  let agentEventsLeft = expiredAgentEvents
  const transactor: ExpiringHistoryTransactor = {
    run: (work) =>
      work({
        keepHistoryAfterBillingChange: async () => {
          calls.push('kept history after a billing change')
        },
        markHiddenHistory: async (limit) => {
          const marked = Math.min(limit, markLeft)
          markLeft -= marked
          calls.push(`marked ${marked}`)
          return marked
        },
        deletionCutoff: async () => {
          calls.push('read the cutoff')
          return cutoff
        },
        deleteExpiredMessages: async (limit, deletedBefore) => {
          const messages = Math.min(limit, messagesLeft)
          messagesLeft -= messages
          calls.push(`messages ${messages} before ${deletedBefore.toISOString()}`)
          return { messages, attachments: messages * 2 }
        },
        deleteExpiredAgentEvents: async (limit, deletedBefore) => {
          const deleted = Math.min(limit, agentEventsLeft)
          agentEventsLeft -= deleted
          calls.push(`agent events ${deleted} before ${deletedBefore.toISOString()}`)
          return deleted
        },
        recordExpired: async (expired) => {
          calls.push(`recorded ${JSON.stringify(expired)}`)
        },
        scheduleNextRun: async (at) => {
          calls.push(`next run at ${at.toISOString()}`)
        },
      }),
  }
  return { transactor, calls }
}

test('a run keeps history over a billing change, marks hidden messages, reads the cutoff once, deletes in batches until one comes back short, records once, and runs again after midnight', async () => {
  const { transactor, calls } = historyOf({ messagesToMark: 3, expiredMessages: 5, expiredAgentEvents: 4 })
  expect(await expireHistory({ transactor }, { batchSize: 2, now })).toEqual({
    messages: 5,
    attachments: 10,
    agentEvents: 4,
  })
  const cutoff = before.toISOString()
  expect(calls).toEqual([
    'kept history after a billing change',
    'marked 2',
    'marked 1',
    'read the cutoff',
    `messages 2 before ${cutoff}`,
    `messages 2 before ${cutoff}`,
    `messages 1 before ${cutoff}`,
    `agent events 2 before ${cutoff}`,
    `agent events 2 before ${cutoff}`,
    `agent events 0 before ${cutoff}`,
    `recorded ${JSON.stringify({ messages: 5, attachments: 10, agentEvents: 4, before })}`,
    `next run at ${nextMidnight}`,
  ])
})

test('a run that deletes only agent events records it', async () => {
  const { transactor, calls } = historyOf({ expiredMessages: 0, expiredAgentEvents: 3 })
  await expireHistory({ transactor }, { batchSize: 2, now })
  expect(calls.at(-2)).toBe(`recorded ${JSON.stringify({ messages: 0, attachments: 0, agentEvents: 3, before })}`)
})

test('a run with nothing expired records nothing and still runs again after midnight', async () => {
  const { transactor, calls } = historyOf({ expiredMessages: 0, expiredAgentEvents: 0 })
  await expireHistory({ transactor }, { batchSize: 2, now })
  const cutoff = before.toISOString()
  expect(calls).toEqual([
    'kept history after a billing change',
    'marked 0',
    'read the cutoff',
    `messages 0 before ${cutoff}`,
    `agent events 0 before ${cutoff}`,
    `next run at ${nextMidnight}`,
  ])
})

test('a workspace without a period, or suspended, still has its marks refreshed but deletes nothing', async () => {
  const { transactor, calls } = historyOf({
    messagesToMark: 1,
    expiredMessages: 4,
    expiredAgentEvents: 4,
    cutoff: null,
  })
  expect(await expireHistory({ transactor }, { batchSize: 2, now })).toEqual({
    messages: 0,
    attachments: 0,
    agentEvents: 0,
  })
  expect(calls).toEqual([
    'kept history after a billing change',
    'marked 1',
    'read the cutoff',
    `next run at ${nextMidnight}`,
  ])
})
