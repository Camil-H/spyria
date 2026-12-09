import {
  authorizationServerAddressOf,
  type MetadataDocument,
  metadataAddressesOf,
  resourceMetadataAddressOf,
  type SignInMetadata,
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
  return authorizationServer && { resource, authorizationServer }
}
