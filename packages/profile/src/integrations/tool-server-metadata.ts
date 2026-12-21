import {
  authorizationServerAddressOf,
  challengeScopesOf,
  type MetadataDocument,
  metadataAddressesOf,
  registeredClientOf,
  registrationEndpointOf,
  resourceMetadataAddressOf,
  type SignInMetadata,
  signInClientRegistrationOf,
  signInScopesOf,
} from '../domain/tool-server-sign-in.ts'

export type ToolServerFetch = (address: string, init: RequestInit) => Promise<Response>

export const unconfiguredToolServerFetch: ToolServerFetch = () =>
  Promise.reject(new Error('No fetch for tool servers is configured'))

export const readSignInMetadata = async (
  fetchFromToolServer: ToolServerFetch,
  url: string,
  timeoutMilliseconds: number,
): Promise<SignInMetadata | undefined> => {
  const answerOf = (address: string, accept: string) =>
    fetchFromToolServer(address, { headers: { accept }, signal: AbortSignal.timeout(timeoutMilliseconds) })
  const documentAt = async (addresses: (string | undefined)[]) => {
    for (const address of addresses.filter((candidate) => candidate !== undefined)) {
      const answer = await answerOf(address, 'application/json').catch(() => undefined)
      const document = answer?.ok ? await answer.json().catch(() => undefined) : undefined
      if (document && typeof document === 'object') return document as MetadataDocument
    }
    return undefined
  }
  const challenge = await answerOf(url, 'application/json, text/event-stream').catch(() => undefined)
  await challenge?.body?.cancel()
  const resource = await documentAt([
    resourceMetadataAddressOf(challenge?.headers.get('www-authenticate')),
    ...metadataAddressesOf(url, 'oauth-protected-resource'),
  ])
  const issuer = resource && authorizationServerAddressOf(resource)
  if (!resource || !issuer || !URL.canParse(issuer)) return undefined
  const authorizationServer = await documentAt([
    ...metadataAddressesOf(issuer, 'oauth-authorization-server'),
    ...metadataAddressesOf(issuer, 'openid-configuration'),
  ])
  const challengeScopes = challengeScopesOf(challenge?.headers.get('www-authenticate'))
  return authorizationServer && { resource, authorizationServer, challengeScopes }
}

export const registerSignInClient = async (
  fetchFromToolServer: ToolServerFetch,
  metadata: SignInMetadata,
  redirectUri: string,
  timeoutMilliseconds: number,
) => {
  const registrationEndpoint = registrationEndpointOf(metadata)
  if (!registrationEndpoint || !URL.canParse(registrationEndpoint)) return undefined
  const scopes = signInScopesOf(metadata)
  const answer = await fetchFromToolServer(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(signInClientRegistrationOf(redirectUri, scopes)),
    signal: AbortSignal.timeout(timeoutMilliseconds),
  })
  if (!answer.ok) throw new Error(`The provider refused to register Spyria with status ${answer.status}`)
  const client = registeredClientOf(await answer.json().catch(() => undefined))
  if (!client) throw new Error('The provider registered Spyria without a client id')
  return { ...client, scopes }
}
