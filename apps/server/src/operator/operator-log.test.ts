import { expect, test } from 'bun:test'
import { archiveReferenceOf } from './operator-log.ts'

const reference = { file: 'spyria-workspace-w-umbrella-2026-12-17.ndjson.gz', bytes: 2048, sha256: 'a'.repeat(64) }

test('an archive reference is a file name, its size and its SHA-256, and nothing else', () => {
  expect(archiveReferenceOf({ ...reference, note: 'ignored' })).toEqual(reference)
  for (const given of [
    undefined,
    null,
    'archive.gz',
    { ...reference, file: '' },
    { ...reference, file: '/home/operator/archive.gz' },
    { ...reference, file: 'archives\\archive.gz' },
    { ...reference, file: 'a'.repeat(256) },
    { ...reference, bytes: 0 },
    { ...reference, bytes: 1.5 },
    { ...reference, bytes: '2048' },
    { ...reference, sha256: 'A'.repeat(64) },
    { ...reference, sha256: 'a'.repeat(63) },
  ])
    expect(archiveReferenceOf(given)).toBeUndefined()
})
