import type { BillingEvent, BillingEventVerifier } from '../contracts/billing-provider.ts'
import { WebhookSignatureNotValid } from '../domain/errors.ts'

const toleranceSeconds = 300
const encoder = new TextEncoder()

const hmacHexOf = async (secret: string, payload: string) => {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(payload))).toHex()
}

const isSameText = (left: string, right: string) => {
  if (left.length !== right.length) return false
  let difference = 0
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index)
  return difference === 0
}

export const stripeSignatureOf = async (secret: string, body: string, timestampSeconds: number) =>
  `t=${timestampSeconds},v1=${await hmacHexOf(secret, `${timestampSeconds}.${body}`)}`

const signaturePartsOf = (header: string) => {
  const parts = header.split(',').map((part) => part.trim().split('='))
  return {
    timestamp: Number(parts.find(([name]) => name === 't')?.[1]),
    signatures: parts.filter(([name]) => name === 'v1').map(([, value]) => value ?? ''),
  }
}

type StripeObject = Readonly<{
  object?: string
  id?: string
  subscription?: string | null
  parent?: { subscription_details?: { subscription?: string | null } | null } | null
}>

const subscriptionIdOf = (object: StripeObject | undefined) => {
  if (object?.object === 'subscription') return object.id ?? null
  if (object?.object === 'checkout.session') return object.subscription ?? null
  if (object?.object === 'invoice')
    return object.subscription ?? object.parent?.subscription_details?.subscription ?? null
  return null
}

export const createStripeEventVerifier = (
  webhookSecret: string,
  nowSeconds = () => Math.floor(Date.now() / 1000),
): BillingEventVerifier => ({
  eventFrom: async ({ body, signature }) => {
    const { timestamp, signatures } = signaturePartsOf(signature ?? '')
    if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds() - timestamp) > toleranceSeconds)
      throw new WebhookSignatureNotValid()
    const expected = await hmacHexOf(webhookSecret, `${timestamp}.${body}`)
    if (!signatures.some((candidate) => isSameText(candidate, expected))) throw new WebhookSignatureNotValid()
    const event = JSON.parse(body) as { id?: string; type?: string; data?: { object?: StripeObject } }
    if (typeof event.id !== 'string' || typeof event.type !== 'string') throw new WebhookSignatureNotValid()
    return {
      id: event.id,
      type: event.type,
      subscriptionId: subscriptionIdOf(event.data?.object),
    } satisfies BillingEvent
  },
})
