import { createHash, createHmac } from 'node:crypto'
import { isSameSecret } from '../auth/same-secret.ts'

export type OperatorRequest = { method: string; pathAndQuery: string; body: string }

export const operatorAuthorizationScheme = 'Spyria-Operator'
const allowedClockSkewSeconds = 300
const authorizationPattern = new RegExp(`^${operatorAuthorizationScheme} (\\d{1,12})\\.([\\w-]{1,128})$`)

export const operatorSignatureOf = (key: string, { method, pathAndQuery, body }: OperatorRequest, timestamp: number) =>
  createHmac('sha384', key)
    .update(
      `spyria-operator.${method.toUpperCase()}.${pathAndQuery}.${timestamp}.${createHash('sha256').update(body).digest('hex')}`,
    )
    .digest('base64url')

export const isSignedByOperator = (
  key: string,
  authorization: string | undefined,
  request: OperatorRequest,
  now = Date.now(),
) => {
  const [, timestampText = '', signature = ''] = authorizationPattern.exec(authorization ?? '') ?? []
  const timestamp = Number(timestampText)
  if (!timestampText || Math.abs(now / 1000 - timestamp) > allowedClockSkewSeconds) return false
  return isSameSecret(operatorSignatureOf(key, request, timestamp), signature)
}
