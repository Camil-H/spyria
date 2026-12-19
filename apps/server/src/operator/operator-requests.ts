import { createHash, createHmac } from 'node:crypto'
import { isSameSecret } from '../auth/same-secret.ts'

export type OperatorRequest = { method: string; pathAndQuery: string; body: string }

export const operatorAuthorizationScheme = 'Spyria-Operator'
const allowedClockSkewSeconds = 300
const authorizationPattern = new RegExp(
  `^${operatorAuthorizationScheme} (\\d{1,12})\\.([\\w-]{16,64})\\.([\\w-]{1,128})$`,
)

export const operatorSignatureOf = (
  key: string,
  { method, pathAndQuery, body }: OperatorRequest,
  { timestamp, nonce }: { timestamp: number; nonce: string },
) =>
  createHmac('sha384', key)
    .update(
      `spyria-operator.${method.toUpperCase()}.${pathAndQuery}.${timestamp}.${nonce}.${createHash('sha256').update(body).digest('hex')}`,
    )
    .digest('base64url')

export const operatorSignatureIn = (
  key: string,
  authorization: string | undefined,
  request: OperatorRequest,
  now = Date.now(),
) => {
  const [, timestampText = '', nonce = '', signature = ''] = authorizationPattern.exec(authorization ?? '') ?? []
  const timestamp = Number(timestampText)
  if (!timestampText || Math.abs(now / 1000 - timestamp) > allowedClockSkewSeconds) return undefined
  if (!isSameSecret(operatorSignatureOf(key, request, { timestamp, nonce }), signature)) return undefined
  return { signature, validUntil: (timestamp + allowedClockSkewSeconds) * 1000 }
}

export const createSpentSignatures = () => {
  const validUntilBySignature = new Map<string, number>()
  return {
    spend: ({ signature, validUntil }: { signature: string; validUntil: number }, now = Date.now()) => {
      for (const [spent, until] of validUntilBySignature) if (until < now) validUntilBySignature.delete(spent)
      if (validUntilBySignature.has(signature)) return false
      validUntilBySignature.set(signature, validUntil)
      return true
    },
  }
}
