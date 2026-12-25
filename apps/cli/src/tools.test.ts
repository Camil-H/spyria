import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type PinnedTool, pinnedTools, type ToolName, toolPathOf, toolPlatformOf } from './tools.ts'

const cosign = pinnedTools.cosign.version
const tofu = pinnedTools.tofu.version
const folder = mkdtempSync(join(tmpdir(), 'spyria-tools-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const binary = new TextEncoder().encode('#!/bin/sh\necho cosign\n')
const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
const pinsFor = (bytes: Uint8Array): Record<ToolName, PinnedTool> => ({
  ...pinnedTools,
  cosign: { ...pinnedTools.cosign, sha256: { ...pinnedTools.cosign.sha256, linux_arm64: sha256Of(bytes) } },
})
const sourcesOf = (downloadable: Uint8Array, installed?: string) => {
  const downloaded: string[] = []
  return {
    downloaded,
    sources: {
      pins: pinsFor(binary),
      folder,
      platform: 'linux_arm64' as const,
      download: async (url: string) => {
        downloaded.push(url)
        return downloadable
      },
      installedVersionOf: () => installed,
    },
  }
}

test('setup fetches cosign at the pinned version for the platform into its own folder, then reuses it', async () => {
  const first = sourcesOf(binary)
  const path = await toolPathOf('cosign', first.sources)
  expect(path).toBe(join(folder, `cosign-${cosign}`, 'cosign'))
  expect(first.downloaded).toEqual([
    `https://github.com/sigstore/cosign/releases/download/v${cosign}/cosign-linux-arm64`,
  ])
  expect(readFileSync(path, 'utf8')).toBe('#!/bin/sh\necho cosign\n')
  expect(statSync(path).mode & 0o111).toBe(0o111)

  const again = sourcesOf(binary)
  expect(await toolPathOf('cosign', again.sources)).toBe(path)
  expect(again.downloaded).toEqual([])
})

test('a download that does not match the pinned checksum is refused and never written', async () => {
  const otherFolder = mkdtempSync(join(tmpdir(), 'spyria-tools-'))
  try {
    const tampered = sourcesOf(new TextEncoder().encode('tampered'))
    const failure = await toolPathOf('cosign', { ...tampered.sources, folder: otherFolder }).catch(
      (error: Error) => error.message,
    )
    expect(failure).toBe(
      `https://github.com/sigstore/cosign/releases/download/v${cosign}/cosign-linux-arm64 does not match the checksum this release of spyria pins for it`,
    )
    expect(existsSync(join(otherFolder, `cosign-${cosign}`, 'cosign'))).toBe(false)
  } finally {
    rmSync(otherFolder, { recursive: true, force: true })
  }
})

test('an OpenTofu or cosign already installed is used only at the pinned version', async () => {
  const pinnedTofu = sourcesOf(binary, `{"terraform_version":"${tofu}","platform":"linux_arm64"}`)
  expect(await toolPathOf('tofu', pinnedTofu.sources)).toBe('tofu')
  expect(pinnedTofu.downloaded).toEqual([])
  const pinnedCosign = sourcesOf(binary, `{"gitVersion":"v${cosign}"}`)
  expect(await toolPathOf('cosign', pinnedCosign.sources)).toBe('cosign')

  const olderCosign = sourcesOf(binary, '{"gitVersion":"v2.4.0"}')
  expect(await toolPathOf('cosign', { ...olderCosign.sources, folder: mkdtempSync(join(folder, 'older-')) })).toEndWith(
    join(`cosign-${cosign}`, 'cosign'),
  )
  expect(olderCosign.downloaded).toHaveLength(1)
  const unreadable = sourcesOf(binary, `OpenTofu v${tofu}`)
  expect(
    await toolPathOf('tofu', { ...unreadable.sources, folder: join(folder, 'missing') }).catch(() => 'fetched'),
  ).toBe('fetched')
  expect(unreadable.downloaded).toEqual([
    `https://github.com/opentofu/opentofu/releases/download/v${tofu}/tofu_${tofu}_linux_arm64.zip`,
  ])
})

test('the tools are fetched for Linux and macOS on x64 and arm64 only', () => {
  expect(toolPlatformOf('linux', 'x64')).toBe('linux_amd64')
  expect(toolPlatformOf('darwin', 'arm64')).toBe('darwin_arm64')
  expect(() => toolPlatformOf('win32', 'x64')).toThrow('OpenTofu and cosign are not fetched for win32 on x64')
})

test('the upgrade job image runs the OpenTofu and cosign that setup pins', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8')
  expect(dockerfile).toContain(`ghcr.io/opentofu/opentofu:${pinnedTools.tofu.version}@sha256:`)
  expect(dockerfile).toContain(`ghcr.io/sigstore/cosign/cosign:v${pinnedTools.cosign.version}@sha256:`)
})
