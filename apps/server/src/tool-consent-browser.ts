import type { Context } from 'hono'
import { deleteCookie, getCookie } from 'hono/cookie'

const consentCookiePath = '/gateway-oauth'
const consentLifetimeSeconds = 60 * 60

const consentCookieNameOf = (state: string) =>
  `spyria_consent_${new Bun.CryptoHasher('sha256').update(state).digest('hex').slice(0, 32)}`

const stateOf = (authorizeUrl: unknown) => {
  if (typeof authorizeUrl !== 'string' || !URL.canParse(authorizeUrl)) return null
  return new URL(authorizeUrl).searchParams.get('state')
}

export const bindConsentToBrowser = async (response: Response, appOrigin: string) => {
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) return response
  const { authorizeUrl } = ((await response.clone().json()) ?? {}) as { authorizeUrl?: unknown }
  const state = stateOf(authorizeUrl)
  if (!state) return response
  const secure = new URL(appOrigin).hostname === 'localhost' ? '' : '; Secure'
  response.headers.append(
    'set-cookie',
    `${consentCookieNameOf(state)}=1; Max-Age=${consentLifetimeSeconds}; Path=${consentCookiePath}; HttpOnly; SameSite=Lax${secure}`,
  )
  return response
}

export const takeConsentOfThisBrowser = (context: Context) => {
  const state = context.req.query('state')
  if (!state) return false
  const name = consentCookieNameOf(state)
  if (!getCookie(context, name)) return false
  deleteCookie(context, name, { path: consentCookiePath })
  return true
}
