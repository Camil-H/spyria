import { createHash, createHmac } from 'node:crypto'

export type AwsCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
type SignedRequest = {
  method: string
  host: string
  path: string
  query?: string
  headers: Record<string, string>
  body: string
  region: string
  service: string
  now: Date
}

const sha256Of = (text: string) => createHash('sha256').update(text).digest('hex')
const hmacOf = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest()

export const signedHeadersOf = (
  credentials: AwsCredentials,
  { method, host, path, query = '', headers, body, region, service, now }: SignedRequest,
): Record<string, string> => {
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const date = amzDate.slice(0, 8)
  const allHeaders: Record<string, string> = {
    ...headers,
    host,
    'x-amz-date': amzDate,
    ...(credentials.sessionToken && { 'x-amz-security-token': credentials.sessionToken }),
  }
  const names = Object.keys(allHeaders)
    .map((name) => name.toLowerCase())
    .toSorted()
  const headerValueOf = (name: string) =>
    String(Object.entries(allHeaders).find(([given]) => given.toLowerCase() === name)?.[1] ?? '').trim()
  const signedHeaders = names.join(';')
  const canonicalRequest = [
    method,
    path,
    query,
    ...names.map((name) => `${name}:${headerValueOf(name)}`),
    '',
    signedHeaders,
    sha256Of(body),
  ].join('\n')
  const scope = `${date}/${region}/${service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Of(canonicalRequest)].join('\n')
  const signingKey = ['aws4_request', service, region, date]
    .toReversed()
    .reduce<string | Buffer>((key, part) => hmacOf(key, part), `AWS4${credentials.secretAccessKey}`)
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  const { host: _host, ...sent } = allHeaders
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}
