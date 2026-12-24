import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { webAppResponse } from './web-app.ts'

const webDist = mkdtempSync(join(tmpdir(), 'spyria-web-dist-'))
writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Spyria</title>')
writeFileSync(join(webDist, 'favicon.ico'), 'icon bytes')
afterAll(() => rmSync(webDist, { recursive: true, force: true }))

const get = (path: string) => webAppResponse(webDist, new Request(`https://spyria.example${path}`))

test('a file at the root of the web build, such as the favicon, is served as itself rather than as the app page', async () => {
  const response = await get('/favicon.ico')
  expect(await response?.text()).toBe('icon bytes')
  expect(response?.headers.get('content-type')).toBe('image/x-icon')
})

test('a path the web build does not hold falls back to the app page', async () => {
  expect(await (await get('/start'))?.text()).toBe('<!doctype html><title>Spyria</title>')
})
