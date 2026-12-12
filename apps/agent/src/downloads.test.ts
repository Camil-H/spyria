import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { createDownloads, maximumDownloadChunkBytes } from './downloads.ts'

const base = mkdtempSync(join(tmpdir(), 'spyria-downloads-test-'))
const workspace = join(base, 'workspace')
const outside = join(base, 'outside')
afterAll(() => rmSync(base, { recursive: true, force: true }))

const write = (files: Record<string, string | Uint8Array>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(workspace, path, '..'), { recursive: true })
    writeFileSync(join(workspace, path), content)
  }
}
mkdirSync(outside)
writeFileSync(join(outside, 'secret.txt'), 'outside')
write({
  'brand/hero.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
  'brand/logos/mark.svg': '<svg/>',
  'brand/notes – été.txt': 'accents',
  'brand/ignored.log': 'ignored',
  'readme.md': '# Brief',
  '.gitignore': '*.log\n',
})
mkdirSync(join(workspace, 'brand', 'empty'))
mkdirSync(join(workspace, '.git'))
writeFileSync(join(workspace, '.git', 'HEAD'), 'ref: refs/heads/main\n')
symlinkSync(outside, join(workspace, 'brand', 'linked'))
Bun.spawnSync(['git', 'init', '-q'], { cwd: workspace })

const zipFolders = () => readdirSync(tmpdir()).filter((name) => name.startsWith('spyria-download-'))
const environment = () => ({ PATH: process.env.PATH ?? '' })
const downloads = createDownloads(workspace, environment)

const prepared = async (path: unknown) =>
  (await downloads.prepare({ path })) as { token: string; name: string; size: number } & { failure?: string }

const chunkOf = (token: string, start: number, end: number) =>
  downloads.chunk(new URLSearchParams({ token, start: String(start), end: String(end) }))

const bytesOf = async ({ token, size }: { token: string; size: number }, chunkBytes = 3) => {
  const parts: Buffer[] = []
  for (let start = 0; start < size; start += chunkBytes) {
    const chunk = await chunkOf(token, start, Math.min(size, start + chunkBytes))
    parts.push(Buffer.from(chunk?.content ?? '', 'base64'))
  }
  return Buffer.concat(parts)
}

type Unzipped = { name: string; content: Buffer; isFolder: boolean }
const unzipped = (zip: Buffer): Unzipped[] => {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const count = zip.readUInt16LE(end + 10)
  let offset = zip.readUInt32LE(end + 16)
  const entries: Unzipped[] = []
  for (let index = 0; index < count; index++) {
    expect(zip.readUInt32LE(offset)).toBe(0x02014b50)
    const crc = zip.readUInt32LE(offset + 16)
    const size = zip.readUInt32LE(offset + 24)
    const nameLength = zip.readUInt16LE(offset + 28)
    const local = zip.readUInt32LE(offset + 42)
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString('utf8')
    expect(zip.readUInt32LE(local)).toBe(0x04034b50)
    expect(zip.readUInt32LE(local + 14)).toBe(crc)
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const content = zip.subarray(dataStart, dataStart + size)
    expect(crc32(content)).toBe(crc)
    entries.push({ name, content, isFolder: name.endsWith('/') })
    offset += 46 + nameLength
  }
  return entries
}

test('a file is read back whole in chunks of any size, then forgotten once its last byte is read', async () => {
  const download = await prepared('brand/hero.png')
  expect(download).toEqual({ token: expect.any(String), name: 'hero.png', size: 8 })
  expect(await bytesOf(download)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
  expect(await chunkOf(download.token, 0, 8)).toBeUndefined()
})

test('a folder is a zip named after it, holding its visible files and folders under its name, without .git, ignored files or links', async () => {
  const download = await prepared('brand')
  expect(download.name).toBe('brand.zip')
  const entries = unzipped(await bytesOf(download, 64))
  expect(entries.map(({ name }) => name).sort()).toEqual([
    'brand/empty/',
    'brand/hero.png',
    'brand/logos/',
    'brand/logos/mark.svg',
    'brand/notes – été.txt',
  ])
  expect(entries.find(({ name }) => name === 'brand/logos/mark.svg')?.content.toString()).toBe('<svg/>')
  expect(entries.find(({ name }) => name.startsWith('brand/notes'))?.content.toString()).toBe('accents')
})

test('the whole workspace is a zip of everything visible at its root, and its temporary file is removed once read', async () => {
  const foldersBefore = zipFolders()
  const download = await prepared('')
  expect(download.name).toBe('files.zip')
  expect(zipFolders().length).toBe(foldersBefore.length + 1)
  const names = unzipped(await bytesOf(download, 1024)).map(({ name }) => name)
  expect(names).toContain('readme.md')
  expect(names).toContain('brand/hero.png')
  expect(names).toContain('.gitignore')
  expect(names.some((name) => name.startsWith('.git/') || name.endsWith('.log'))).toBe(false)
  expect(zipFolders()).toEqual(foldersBefore)
})

test.each([undefined, 42, '../outside/secret.txt', '/etc/hosts', 'brand/linked/secret.txt', 'missing.txt'])(
  'a path that is not a file or folder inside the workspace is refused as missing: %p',
  async (path) => {
    expect(await downloads.prepare({ path })).toEqual({ failure: 'missing' })
  },
)

test('a chunk with an unknown token, a range starting out of the file, or over the chunk limit is refused', async () => {
  const download = await prepared('readme.md')
  expect(await chunkOf('not-a-token', 0, 1)).toBeUndefined()
  expect(await chunkOf(crypto.randomUUID(), 0, 1)).toBeUndefined()
  expect(await chunkOf(download.token, 2, 2)).toBeUndefined()
  expect(await chunkOf(download.token, -1, 2)).toBeUndefined()
  expect(await chunkOf(download.token, download.size, download.size + 1)).toBeUndefined()
  expect(await chunkOf(download.token, 0, maximumDownloadChunkBytes + 1)).toBeUndefined()
  expect(Buffer.from((await chunkOf(download.token, 2, 7))?.content ?? '', 'base64').toString()).toBe('Brief')
})

test('a chunk that runs past the end of the file is cut at its end, so every chunk can ask for the same span, and the download is then forgotten', async () => {
  const download = await prepared('readme.md')
  const chunk = await chunkOf(download.token, 2, maximumDownloadChunkBytes)
  expect(Buffer.from(chunk?.content ?? '', 'base64').toString()).toBe('Brief')
  expect(await chunkOf(download.token, 0, 1)).toBeUndefined()
})

test('a download not read for fifteen minutes is forgotten', async () => {
  let now = 0
  const clocked = createDownloads(workspace, environment, () => now)
  const download = (await clocked.prepare({ path: 'readme.md' })) as { token: string }
  now = 15 * 60_000 + 1
  await clocked.prepare({ path: 'readme.md' })
  expect(await clocked.chunk(new URLSearchParams({ token: download.token, start: '0', end: '1' }))).toBeUndefined()
})

test('a zip still being read is never removed for a new one: a fourth folder waits until one is idle for five minutes, and a file download removes no zip', async () => {
  let now = 0
  const clocked = createDownloads(workspace, environment, () => now)
  const zips = []
  for (let index = 0; index < 3; index++) zips.push((await clocked.prepare({ path: 'brand' })) as { token: string })
  expect(await clocked.prepare({ path: 'brand' })).toEqual({ failure: 'busy' })
  expect(await clocked.prepare({ path: 'readme.md' })).toMatchObject({ name: 'readme.md' })
  const readable = async ({ token }: { token: string }) =>
    (await clocked.chunk(new URLSearchParams({ token, start: '0', end: '1' }))) !== undefined
  expect(await Promise.all(zips.map(readable))).toEqual([true, true, true])

  now = 4 * 60_000
  expect(await clocked.prepare({ path: 'brand' })).toEqual({ failure: 'busy' })
  now = 5 * 60_000 + 1
  const [first, second, third] = zips as [{ token: string }, { token: string }, { token: string }]
  await readable(second)
  await readable(third)
  expect(await clocked.prepare({ path: 'brand' })).toMatchObject({ name: 'brand.zip' })
  expect(await readable(first)).toBe(false)
  expect(await readable(second)).toBe(true)
  await clocked.stop()
})

test('a download the server gives up on is forgotten at once and its zip removed', async () => {
  const before = zipFolders()
  const download = await prepared('brand')
  expect(zipFolders().length).toBe(before.length + 1)
  expect(await downloads.forget({ token: download.token })).toEqual({})
  expect(zipFolders()).toEqual(before)
  expect(await chunkOf(download.token, 0, 1)).toBeUndefined()
  expect(await downloads.forget({ token: '../etc' })).toEqual({})
})

test('folders prepared at the same time count against the three zips while they are written, so the fourth is refused as busy', async () => {
  const together = createDownloads(workspace, environment)
  const outcomes = await Promise.all(Array.from({ length: 5 }, () => together.prepare({ path: 'brand' })))
  expect(outcomes.filter((outcome) => 'token' in outcome)).toHaveLength(3)
  expect(outcomes.filter((outcome) => 'failure' in outcome)).toEqual([{ failure: 'busy' }, { failure: 'busy' }])
  await together.stop()
  expect(await together.prepare({ path: 'brand' })).toMatchObject({ name: 'brand.zip' })
  await together.stop()
})
