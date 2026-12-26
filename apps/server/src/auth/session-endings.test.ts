import { expect, test } from 'bun:test'
import type { Database } from '@spyria/db/postgres'
import { captureLogs, waitFor } from '../testing/testing.ts'
import { releaseSessionEndings, sessionEndingsOf } from './session-endings.ts'

const databaseFailingFirstChecks = (failures: number) => {
  let checks = 0
  const client = Object.assign(
    async () => {
      checks += 1
      if (checks <= failures) throw new Error('The connection was lost')
      return []
    },
    { listen: async () => ({ unlisten: async () => {} }) },
  )
  return { database: { $client: client } as unknown as Database, checksSoFar: () => checks }
}

test('a failed check of ended sessions is tried again until it succeeds, logged once, so an ended session still has its stream closed', async () => {
  const { database, checksSoFar } = databaseFailingFirstChecks(2)
  const logs = captureLogs()
  let hasEnded = false
  try {
    sessionEndingsOf(database).watch({
      workspaceId: 'workspace-acme',
      sessionId: 'session-guest',
      end: () => {
        hasEnded = true
      },
    })
    await waitFor(() => hasEnded, 8000)
    expect(checksSoFar()).toBe(3)
    expect(logs.events.filter((event) => event.event === 'session.ending_check_failed')).toHaveLength(1)
  } finally {
    logs.restore()
    await releaseSessionEndings(database)
  }
}, 10_000)
