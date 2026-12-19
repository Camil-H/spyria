import type { AwsCredentials } from './aws-signature.ts'

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>
export type Environment = Record<string, string | undefined>

export class CloudIdentityMissing extends Error {
  constructor() {
    super('This server has no cloud identity')
  }
}

export class CloudRefused extends Error {
  constructor(
    readonly what: string,
    readonly status: number,
    readonly answer: string,
  ) {
    super(`${what} answered ${status}: ${answer}`)
  }
}

const maximumAnswerLength = 300

export const answeredBy = async (response: Response, what: string) => {
  if (response.ok) return response
  throw new CloudRefused(what, response.status, (await response.text()).slice(0, maximumAnswerLength))
}

export const awsCredentialsOf = async (fetchWith: Fetch, environment: Environment): Promise<AwsCredentials> => {
  const path = environment.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
  if (!path) throw new CloudIdentityMissing()
  const answer = (await (await answeredBy(await fetchWith(`http://169.254.170.2${path}`), 'The task role')).json()) as {
    AccessKeyId: string
    SecretAccessKey: string
    Token?: string
  }
  return { accessKeyId: answer.AccessKeyId, secretAccessKey: answer.SecretAccessKey, sessionToken: answer.Token }
}

export const azureAuthorizationOf = async (fetchWith: Fetch, environment: Environment, clientId: string) => {
  const { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: header } = environment
  if (!endpoint || !header) throw new CloudIdentityMissing()
  const query = new URLSearchParams({
    resource: 'https://management.azure.com/',
    'api-version': '2019-08-01',
    client_id: clientId,
  })
  const answer = await answeredBy(
    await fetchWith(`${endpoint}?${query}`, { headers: { 'x-identity-header': header } }),
    'The managed identity',
  )
  return { authorization: `Bearer ${((await answer.json()) as { access_token: string }).access_token}` }
}

export const gcpAuthorizationOf = async (fetchWith: Fetch) => {
  const answer = await answeredBy(
    await fetchWith('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'metadata-flavor': 'Google' },
    }),
    'The metadata server',
  )
  return { authorization: `Bearer ${((await answer.json()) as { access_token: string }).access_token}` }
}
