import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { binaryNameOf, replaceOwnBinary } from './cli-binary.ts'
import { checksumIn } from './release-assets.ts'

const root = mkdtempSync(join(tmpdir(), 'spyria-cli-binary-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const name = binaryNameOf(process.platform, process.arch)
const newBinary = new TextEncoder().encode('new spyria')
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
const assetsWith = (checksums: string) => async (asset: string) =>
  new TextEncoder().encode(
    asset === 'spyria-checksums.txt' ? checksums : asset === name ? 'new spyria' : 'signature bundle',
  )

test('the checksum of a binary is read from its line of the checksums file', () => {
  expect(checksumIn(`aaa  spyria-linux-x64\nbbb  spyria-linux-arm64\n`, 'spyria-linux-arm64')).toBe('bbb')
  expect(checksumIn('aaa  spyria-linux-x64\n', 'spyria-darwin-arm64')).toBeUndefined()
})

test('the spyria tool replaces itself only with a binary that matches the checksums, and only with signed checksums when cosign is there', async () => {
  const executable = join(root, 'spyria')
  const reset = () => writeFileSync(executable, 'old spyria', { mode: 0o755 })
  const outcome = (promise: Promise<unknown>) =>
    promise.then(
      () => 'replaced',
      (error: Error) => error.message,
    )
  reset()
  expect(
    await outcome(
      replaceOwnBinary('1.4.0', {
        executable,
        download: assetsWith(`${'0'.repeat(64)}  ${name}\n`),
        hasCosign: () => false,
      }),
    ),
  ).toBe(`The ${name} of Spyria 1.4.0 does not match its checksum: the spyria tool is kept`)
  expect(readFileSync(executable, 'utf8')).toBe('old spyria')

  const checksums = `${sha256(newBinary)}  ${name}\n`
  expect(
    await outcome(
      replaceOwnBinary('1.4.0', {
        executable,
        download: assetsWith(checksums),
        hasCosign: () => true,
        verify: async () => false,
      }),
    ),
  ).toBe('The checksums of Spyria 1.4.0 are not signed by its Publish workflow: the spyria tool is kept')
  expect(readFileSync(executable, 'utf8')).toBe('old spyria')

  expect(
    await outcome(
      replaceOwnBinary('1.4.0', {
        executable,
        download: assetsWith(checksums),
        hasCosign: () => true,
        verify: async () => true,
      }),
    ),
  ).toBe('replaced')
  expect(readFileSync(executable, 'utf8')).toBe('new spyria')
  expect(statSync(executable).mode & 0o777).toBe(0o755)
})

test('without cosign the spyria tool still replaces itself after its checksum, and says its signature was not checked', async () => {
  const executable = join(root, 'spyria-without-cosign')
  writeFileSync(executable, 'old spyria', { mode: 0o755 })
  const warnings: string[] = []
  await replaceOwnBinary('1.4.0', {
    executable,
    download: assetsWith(`${sha256(newBinary)}  ${name}\n`),
    hasCosign: () => false,
    warn: (message) => void warnings.push(message),
  })
  expect(readFileSync(executable, 'utf8')).toBe('new spyria')
  expect(warnings).toEqual([
    'cosign is missing, so the signature of the spyria tool of 1.4.0 is not checked, only its checksum: install cosign to have it checked',
  ])
})
