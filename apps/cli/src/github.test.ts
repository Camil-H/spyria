import { afterAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { repository, signedInGithubToken } from './github.ts'
import { isPublishedRelease, latestVersion } from './release.ts'
import { downloadFrom, releaseAssetsOf } from './release-assets.ts'
import { encoded, publishedOf } from './testing/fakes.ts'

const token = 'test-login'
const published = publishedOf({ 'spyria-tofu.json': encoded('the modules') })
const names = Object.keys(published)
const storageAuthorizations: (string | null)[] = []
const releaseReads: string[] = []

const storage = Bun.serve({
  port: 0,
  fetch: (request) => {
    storageAuthorizations.push(request.headers.get('authorization'))
    return new Response(Buffer.from(published[new URL(request.url).pathname.slice(1)] ?? []))
  },
})
const privateRepository = Bun.serve({
  port: 0,
  fetch: (request) => {
    if (request.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 404 })
    const path = new URL(request.url).pathname.replace(`/repos/${repository}/`, '')
    if (path === 'releases/latest') return Response.json({ tag_name: 'v1.4.0' })
    if (path === 'releases/tags/v1.4.0') {
      releaseReads.push(path)
      return Response.json({ draft: false, prerelease: false, assets: names.map((name, id) => ({ id, name })) })
    }
    const name = names[Number(path.replace('releases/assets/', ''))]
    if (name === undefined || request.headers.get('accept') !== 'application/octet-stream')
      return new Response(null, { status: 404 })
    return Response.redirect(`${storage.url}${name}`, 302)
  },
})
const api = privateRepository.url.origin
const folder = mkdtempSync(join(tmpdir(), 'spyria-gh-'))

afterAll(async () => {
  await Promise.all([storage.stop(true), privateRepository.stop(true)])
  rmSync(folder, { recursive: true, force: true })
})

const ghAnswering = (name: string, script: string) => {
  const path = join(folder, name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
  return path
}

test('a signed-in tool reads the releases of a private repository and verifies what it downloads', async () => {
  expect(await latestVersion({ token, api })).toBe('1.4.0')
  expect(await isPublishedRelease('1.4.0', { token, api })).toBe(true)
  const assets = await releaseAssetsOf('1.4.0', {
    download: downloadFrom('1.4.0', { token, api }),
    verify: async () => true,
    isSignatureChecked: true,
  })
  releaseReads.length = 0
  expect(new TextDecoder().decode(await assets.verified('spyria-tofu.json'))).toBe('the modules')
  expect(releaseReads).toEqual([])
})

test('the GitHub login never reaches the storage GitHub redirects a download to', async () => {
  storageAuthorizations.length = 0
  await downloadFrom('1.4.0', { token, api })('spyria-tofu.json')
  expect(storageAuthorizations).toEqual([null])
})

test('a login that cannot read the repository is told how to sign in, without its token', async () => {
  const refusal = await downloadFrom('1.4.0', { token: 'another-login', api })('spyria-tofu.json').catch(String)
  expect(refusal).toContain('gh auth login')
  expect(refusal).not.toContain('another-login')
  expect(await isPublishedRelease('1.4.0', { api })).toBe(false)
})

test('a file the release does not have is named', async () => {
  await expect(downloadFrom('1.4.0', { token, api })('missing.json')).rejects.toThrow(
    'The release 1.4.0 has no missing.json',
  )
})

test('the login comes from the GitHub CLI, and a missing or signed-out one means none', () => {
  expect(signedInGithubToken(ghAnswering('signed-in', 'echo test-login'))).toBe(token)
  expect(signedInGithubToken(ghAnswering('signed-out', 'echo "no oauth token" >&2; exit 1'))).toBeUndefined()
  expect(signedInGithubToken(null)).toBeUndefined()
})
