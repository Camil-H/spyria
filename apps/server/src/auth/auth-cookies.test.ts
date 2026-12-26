import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { authCookieNameOf, sessionCookieOptions, sessionIdInCookieOf, setSessionCookie } from './routes.ts'

const session = { workspaceId: 'acme', sessionId: 'session-1' } as Parameters<typeof setSessionCookie>[2]
const sessionCookieOf = async (appOrigin: string) =>
  (
    await new Hono()
      .get('/', (context) => {
        setSessionCookie(context, appOrigin, session)
        return context.body(null)
      })
      .request('/')
  ).headers.getSetCookie()

test('over HTTPS the sign-in cookies are __Host- cookies, which a sibling subdomain cannot plant: Secure, on / and with no Domain', async () => {
  const appOrigin = 'https://spyria.example.com'
  expect(authCookieNameOf(appOrigin, 'spyria_login')).toBe('__Host-spyria_login')
  expect(sessionCookieOptions(appOrigin)).toMatchObject({ secure: true, path: '/' })
  expect(sessionCookieOptions(appOrigin)).not.toHaveProperty('domain')
  const [cookie = ''] = await sessionCookieOf(appOrigin)
  expect(cookie.startsWith('__Host-spyria_s_acme=session-1;')).toBe(true)
  expect(cookie).toContain('Path=/;')
  expect(cookie).toContain('Secure')
  expect(cookie).not.toContain('Domain=')
})

test('a session cookie without the __Host- prefix is not read over HTTPS, so a planted one signs nobody in', async () => {
  const sessionIdRead = async (cookie: string) => {
    const app = new Hono().get('/', (context) =>
      context.text(sessionIdInCookieOf(context, 'https://spyria.example.com', 'acme') ?? ''),
    )
    return (await app.request('/', { headers: { cookie } })).text()
  }
  expect(await sessionIdRead('spyria_s_acme=planted')).toBe('')
  expect(await sessionIdRead('__Host-spyria_s_acme=session-1')).toBe('session-1')
})

test('on localhost, where browsers may refuse Secure cookies over HTTP, the sign-in cookies keep their plain names', async () => {
  const appOrigin = 'http://localhost:5190'
  expect(authCookieNameOf(appOrigin, 'spyria_login')).toBe('spyria_login')
  const [cookie = ''] = await sessionCookieOf(appOrigin)
  expect(cookie.startsWith('spyria_s_acme=session-1;')).toBe(true)
  expect(cookie).not.toContain('Secure')
})
