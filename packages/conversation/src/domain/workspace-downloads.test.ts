import { expect, test } from 'bun:test'
import { chunkRangeOf, downloadChunkBytes, downloadNameOf, secretOverlapBytes } from './workspace-downloads.ts'

test('each chunk after the first is read again from 4 KB before it, always over the same span, so a secret split across two chunks is still seen whole by a personal host', () => {
  expect(chunkRangeOf(0, 10)).toEqual({ start: 0, end: downloadChunkBytes, skippedBytes: 0, readBytes: 10 })
  expect(chunkRangeOf(0, downloadChunkBytes * 2)).toEqual({
    start: 0,
    end: downloadChunkBytes,
    skippedBytes: 0,
    readBytes: downloadChunkBytes,
  })
  expect(chunkRangeOf(downloadChunkBytes, downloadChunkBytes + 5)).toEqual({
    start: downloadChunkBytes - secretOverlapBytes,
    end: 2 * downloadChunkBytes,
    skippedBytes: secretOverlapBytes,
    readBytes: secretOverlapBytes + 5,
  })
})

test('the whole workspace downloads under the chat name, a file or folder under its own, never with a path or line break', () => {
  expect(downloadNameOf('', 'files.zip', 'Spring campaign')).toBe('Spring campaign.zip')
  expect(downloadNameOf('brand', 'brand.zip', 'Spring campaign')).toBe('brand.zip')
  expect(downloadNameOf('brand/hero.psd', 'hero.psd', 'Spring campaign')).toBe('hero.psd')
  expect(downloadNameOf('', 'files.zip', 'Q3 / "launch"\n')).toBe('Q3 launch.zip')
})
