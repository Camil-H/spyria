import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import type { CookieOptions } from 'hono/utils/cookie'

const signatureOf = (secret: string, name: string, payload: string) =>
  createHmac('sha512', secret).update(`${name}.${payload}`).digest('base64url')

export const signedValueOf = (secret: string, name: string, value: string) => {
  const payload = Buffer.from(value).toString('base64url')
  return `${payload}.${signatureOf(secret, name, payload)}`
}

export const verifiedValueOf = (secret: string, name: string, signed: string | undefined) => {
  const [payload = '', signature = '', ...rest] = (signed ?? '').split('.')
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
) => setCookie(context, name, signedValueOf(secret, name, value), options)

export const getSignedCookie = (context: Context, secret: string, name: string) =>
  verifiedValueOf(secret, name, getCookie(context, name))
