import { expect, test } from 'bun:test'
import { isArchiveKind, isSameArchiveCounts } from './workspace-archive.ts'

const counts = { member: 2, chat: 1, event: 3, workspace_event: 1, file: 1, file_chunk: 2 }

test('a purge goes ahead only when the archive counts exactly the records the server holds, kind by kind', () => {
  expect(isSameArchiveCounts({ ...counts }, counts)).toBe(true)
  for (const given of [
    { ...counts, event: 2 },
    { ...counts, file_chunk: 1 },
    { ...counts, member: '2' },
    { ...counts, extra: 0 },
    Object.fromEntries(Object.entries(counts).filter(([kind]) => kind !== 'file')),
    undefined,
    null,
    [],
    'counts',
  ])
    expect(isSameArchiveCounts(given, counts)).toBe(false)
})

test('the archive pages only the kinds of records it exports', () => {
  for (const kind of ['member', 'chat', 'event', 'workspace_event', 'file']) expect(isArchiveKind(kind)).toBe(true)
  for (const kind of ['file_chunk', 'users', 'sessions', '', undefined]) expect(isArchiveKind(kind)).toBe(false)
})
