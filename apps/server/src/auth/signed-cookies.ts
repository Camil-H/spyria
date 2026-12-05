import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { CookieOptions } from 'hono/utils/cookie'

const signatureOf = (secret: string, name: string, payload: string) =>
  createHmac('sha512', secret).update(`${name}.${payload}`).digest('base64url')

export const signedCookieValueOf = (secret: string, name: string, value: string) => {
  const payload = Buffer.from(value).toString('base64url')
  return `${payload}.${signatureOf(secret, name, payload)}`
}

export const verifiedCookieValueOf = (secret: string, name: string, cookie: string | undefined) => {
  const [payload = '', signature = '', ...rest] = (cookie ?? '').split('.')
  if (rest.length > 0) return undefined
  const expected = Buffer.from(signatureOf(secret, name, payload))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined
  return Buffer.from(payload, 'base64url').toString()
}

export const setSignedCookie = (
  context: Context,
  name: string,
  value: string,
  secret: string,
  options: CookieOptions,
) => setCookie(context, name, signedCookieValueOf(secret, name, value), options)

export const getSignedCookie = (context: Context, secret: string, name: string) =>
  verifiedCookieValueOf(secret, name, getCookie(context, name))
