import { expect, test } from 'bun:test'
import type { Database } from '@spyria/db/postgres'
import { rejectionOf } from '../testing/testing.ts'
import { archiveLinesStreamOf } from './workspace-archive.ts'

const fakeDatabase = () => {
  const statements: string[] = []
  let released = 0
  const reserved = (strings: TemplateStringsArray) => {
    statements.push(strings.join('?').replace(/\s+/g, ' ').trim().split(' ').slice(0, 2).join(' '))
    const rows: unknown[] = []
    return Object.assign(Promise.resolve(rows), {
      cursor: async function* () {
        yield [{ row: { id: 'row' } }]
      },
    })
  }
  const sql = {
    reserve: async () =>
      Object.assign(reserved, {
        release: () => {
          released += 1
        },
      }),
  } as unknown as Database['$client']
  return { sql, statements, releases: () => released }
}

test('an export nobody reads for a while ends on the live connection, rolling back and releasing it, and its reader is told so', async () => {
  const { sql, statements, releases } = fakeDatabase()
  const reader = archiveLinesStreamOf(sql, 'w-1', { stalledAfterMilliseconds: 30 }).getReader()
  expect((await reader.read()).done).toBe(false)
  await Bun.sleep(100)
  expect(statements.at(-1)).toBe('rollback')
  expect(releases()).toBe(1)
  expect((await rejectionOf(reader.read())).message).toBe('The archive was not read for too long, so its export ended')
})

test('an export read without pause runs to its end, and one cancelled by its reader ends at once', async () => {
  const read = fakeDatabase()
  const reader = archiveLinesStreamOf(read.sql, 'w-1', { stalledAfterMilliseconds: 30 }).getReader()
  const kinds: string[] = []
  for (let line = await reader.read(); !line.done; line = await reader.read()) {
    kinds.push(JSON.parse(new TextDecoder().decode(line.value as Uint8Array)).kind)
    await Bun.sleep(10)
  }
  expect(kinds).toEqual(['archive', 'workspace', 'member', 'chat', 'event', 'workspace_event'])
  expect(read.releases()).toBe(1)

  const cancelled = fakeDatabase()
  const cancelledReader = archiveLinesStreamOf(cancelled.sql, 'w-1', { stalledAfterMilliseconds: 30 }).getReader()
  await cancelledReader.read()
  await cancelledReader.cancel()
  expect(cancelled.statements.at(-1)).toBe('rollback')
  expect(cancelled.releases()).toBe(1)
  await Bun.sleep(60)
  expect(cancelled.releases()).toBe(1)
})
