import { createHash, createHmac, randomBytes } from 'node:crypto'

export type OperatorSettings = { origin: string; key: string }
export type Fetcher = (url: string, init: RequestInit) => Promise<Response>
type OperatorRequest = { method: 'GET' | 'POST'; path: string; body?: object }

export const operatorAuthorizationOf = (
  key: string,
  { method, path, body }: { method: string; path: string; body: string },
  { now = Date.now(), nonce = randomBytes(18).toString('base64url') }: { now?: number; nonce?: string } = {},
) => {
  const timestamp = Math.floor(now / 1000)
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const signature = createHmac('sha384', key)
    .update(`spyria-operator.${method}.${path}.${timestamp}.${nonce}.${bodyHash}`)
    .digest('base64url')
  return `Spyria-Operator ${timestamp}.${nonce}.${signature}`
}

const refusalOf = (origin: string, status: number) => {
  if (status === 401)
    return `${origin} refused the request: this is not the key of its token secret, or this machine's clock is more than 5 minutes off`
  if (status === 429) return `${origin} has had too many operator requests: wait a minute, then try again`
  return `${origin} answered ${status}: try again`
}

export const requestOperator = async (
  { origin, key }: OperatorSettings,
  { method, path, body }: OperatorRequest,
  fetcher: Fetcher = fetch,
  acceptedStatuses: readonly number[] = [],
) => {
  const text = body === undefined ? '' : JSON.stringify(body)
  const response = await fetcher(`${origin}${path}`, {
    method,
    headers: {
      authorization: operatorAuthorizationOf(key, { method, path, body: text }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: text }),
  }).catch((cause: unknown) => {
    throw new Error(`${origin} does not answer: check that Spyria runs, then try again`, { cause })
  })
  if (!response.ok && !acceptedStatuses.includes(response.status)) throw new Error(refusalOf(origin, response.status))
  return response
}
