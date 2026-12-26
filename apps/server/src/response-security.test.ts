import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { pageNonceOf, pagePolicyOf, securedResponses } from './response-security.ts'

const injected = '<script>fetch("//evil.test")</script>'
const appServing = (appOrigin: string) =>
  new Hono()
    .use(securedResponses(appOrigin))
    .get('/page', (context) => {
      context.header('set-cookie', 'spyria=1')
      return context.html(`<p>${injected}</p><script nonce="${pageNonceOf(context)}">close()</script>`)
    })
    .get('/plain', (context) => context.html('<p>No script</p>'))
    .get(
      '/app',
      () =>
        new Response('<!doctype html>', {
          headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'" },
        }),
    )
    .get('/json', (context) => context.json({ status: 'ok' }))

const nonceIn = (policy: string | null) => policy?.match(/'nonce-([^']+)'/)?.[1]

test('a server-rendered page runs only the scripts its builder marked with this response’s nonce, never one injected into its text, loads nothing else and cannot be framed', async () => {
  const app = appServing('http://localhost:5190')
  const served = await app.request('/page')
  const policy = served.headers.get('content-security-policy')
  const nonce = nonceIn(policy)
  expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/)
  expect(policy).toBe(pagePolicyOf(nonce))
  expect(policy).toBe(
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  )
  const page = await served.text()
  expect(page).toContain(`<script nonce="${nonce}">close()</script>`)
  expect(page).toContain(injected)
  expect(policy).not.toContain('sha256')
  expect(nonceIn((await app.request('/page')).headers.get('content-security-policy'))).not.toBe(nonce)
  expect((await app.request('/plain')).headers.get('content-security-policy')).toContain("script-src 'none';")
})

test('over HTTPS every response asks browsers to keep to HTTPS, and a page without a policy gets one with its body and cookies kept', async () => {
  const app = appServing('https://spyria.example.com')
  const served = await app.request('/page')
  expect(served.headers.get('strict-transport-security')).toBe('max-age=31536000')
  expect(nonceIn(served.headers.get('content-security-policy'))).toBeDefined()
  expect(served.headers.getSetCookie()).toEqual(['spyria=1'])
  expect(await served.text()).toBe(
    `<p>${injected}</p><script nonce="${nonceIn(served.headers.get('content-security-policy'))}">close()</script>`,
  )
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
  expect(nonceIn(served.headers.get('content-security-policy'))).toBeDefined()
  expect((await app.request('/json')).headers.has('strict-transport-security')).toBe(false)
})
