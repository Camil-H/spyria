import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { pagePolicyOf, securedResponses } from './response-security.ts'

const sha256Of = (script: string) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`
const page = '<!doctype html><p style="margin:2rem">Signed in</p><script>close()</script>'
const appServing = (appOrigin: string) =>
  new Hono()
    .use(securedResponses(appOrigin))
    .get('/page', (context) => {
      context.header('set-cookie', 'spyria=1')
      return context.html(page)
    })
    .get(
      '/app',
      () =>
        new Response('<!doctype html>', {
          headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'" },
        }),
    )
    .get('/json', (context) => context.json({ status: 'ok' }))

test('a server-rendered page runs only its own inline scripts, loads nothing else and cannot be framed', () => {
  expect(pagePolicyOf(page)).toBe(
    `default-src 'none'; script-src ${sha256Of('close()')}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  )
  expect(pagePolicyOf('<p>No script</p>')).toContain("script-src 'none';")
  expect(pagePolicyOf('<script>a()</script><script>b()</script><script>a()</script>')).toContain(
    `script-src ${sha256Of('a()')} ${sha256Of('b()')};`,
  )
})

test('over HTTPS every response asks browsers to keep to HTTPS, and a page without a policy gets one with its body and cookies kept', async () => {
  const app = appServing('https://spyria.example.com')
  const served = await app.request('/page')
  expect(served.headers.get('strict-transport-security')).toBe('max-age=31536000')
  expect(served.headers.get('content-security-policy')).toBe(pagePolicyOf(page))
  expect(served.headers.getSetCookie()).toEqual(['spyria=1'])
  expect(await served.text()).toBe(page)
  const appPage = await app.request('/app')
  expect(appPage.headers.get('content-security-policy')).toBe("default-src 'self'")
  expect(appPage.headers.get('strict-transport-security')).toBe('max-age=31536000')
  const json = await app.request('/json')
  expect(json.headers.get('strict-transport-security')).toBe('max-age=31536000')
  expect(json.headers.has('content-security-policy')).toBe(false)
  expect(await json.json()).toEqual({ status: 'ok' })
})

test('over plain HTTP no response asks for HTTPS, and pages still get their policy', async () => {
  const app = appServing('http://localhost:5190')
  const served = await app.request('/page')
  expect(served.headers.has('strict-transport-security')).toBe(false)
  expect(served.headers.get('content-security-policy')).toBe(pagePolicyOf(page))
  expect((await app.request('/json')).headers.has('strict-transport-security')).toBe(false)
})
