export type MetadataDocument = Record<string, unknown>
export type SignInMetadata = {
  resource: MetadataDocument
  authorizationServer: MetadataDocument
  challengeScopes?: string[]
}
export type OAuthClient = { clientId: string; clientSecret: string }
export type OrganizationClientNeed = { provider: string; scopes: string[] }

export const toolConsentCallbackPath = '/gateway-oauth/api/oauth/callback'
export const signInClientName = 'Spyria'

const textsOf = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

export const resourceMetadataAddressOf = (wwwAuthenticate: string | null | undefined) =>
  wwwAuthenticate?.match(/resource_metadata="([^"]+)"/)?.[1]

export const challengeScopesOf = (wwwAuthenticate: string | null | undefined) => {
  const scope = wwwAuthenticate?.match(/(?:^|[\s,])scope\s*=\s*(?:"([^"]*)"|([^\s,]+))/i)
  return (scope?.[1] ?? scope?.[2] ?? '').split(/\s+/).filter((name) => name !== '')
}

export const metadataAddressesOf = (address: string, document: string) => {
  const { origin, pathname } = new URL(address)
  const path = pathname.replace(/\/$/, '')
  return [
    ...new Set([
      `${origin}/.well-known/${document}${path}`,
      `${origin}${path}/.well-known/${document}`,
      `${origin}/.well-known/${document}`,
    ]),
  ]
}

export const authorizationServerAddressOf = (resource: MetadataDocument) => textsOf(resource.authorization_servers)[0]

export const providerNameOf = (address: string) => {
  const host = URL.canParse(address) ? new URL(address).hostname : address
  const labels = host.split('.')
  if (labels.length < 2 || /^[\d.]+$/.test(host)) return host
  const isCountrySecondLevel = labels.length > 2 && labels.at(-1)?.length === 2 && (labels.at(-2)?.length ?? 0) <= 3
  const name = labels.at(isCountrySecondLevel ? -3 : -2) ?? host
  return name.charAt(0).toUpperCase() + name.slice(1)
}

export const registrationEndpointOf = ({ authorizationServer }: SignInMetadata) =>
  typeof authorizationServer.registration_endpoint === 'string' ? authorizationServer.registration_endpoint : undefined

export const signInScopesOf = ({ resource, authorizationServer, challengeScopes = [] }: SignInMetadata) => {
  if (challengeScopes.length > 0) return challengeScopes
  const resourceScopes = textsOf(resource.scopes_supported)
  return resourceScopes.length > 0 ? resourceScopes : textsOf(authorizationServer.scopes_supported)
}

export const organizationClientNeedOf = (metadata: SignInMetadata): OrganizationClientNeed | undefined => {
  if (registrationEndpointOf(metadata) !== undefined) return undefined
  const issuer = metadata.authorizationServer.issuer
  return {
    provider: providerNameOf(
      typeof issuer === 'string' ? issuer : (authorizationServerAddressOf(metadata.resource) ?? ''),
    ),
    scopes: signInScopesOf(metadata),
  }
}

export const signInClientRegistrationOf = (redirectUri: string, scopes: string[]) => ({
  client_name: signInClientName,
  redirect_uris: [redirectUri],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
  ...(scopes.length > 0 && { scope: scopes.join(' ') }),
})

export const registeredClientOf = (answer: unknown): OAuthClient | undefined => {
  const { client_id: clientId, client_secret: clientSecret } = (answer ?? {}) as Record<string, unknown>
  if (typeof clientId !== 'string' || clientId === '') return undefined
  return { clientId, clientSecret: typeof clientSecret === 'string' ? clientSecret : '' }
}
