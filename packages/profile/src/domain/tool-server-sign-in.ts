export type MetadataDocument = Record<string, unknown>
export type SignInMetadata = { resource: MetadataDocument; authorizationServer: MetadataDocument }
export type OAuthClient = { clientId: string; clientSecret: string }
export type OrganizationClientNeed = { provider: string; scopes: string[] }

export const toolConsentCallbackPath = '/gateway-oauth/api/oauth/callback'

const textsOf = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

export const resourceMetadataAddressOf = (wwwAuthenticate: string | null | undefined) =>
  wwwAuthenticate?.match(/resource_metadata="([^"]+)"/)?.[1]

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

export const organizationClientNeedOf = ({
  resource,
  authorizationServer,
}: SignInMetadata): OrganizationClientNeed | undefined => {
  if (typeof authorizationServer.registration_endpoint === 'string') return undefined
  const issuer = authorizationServer.issuer
  const resourceScopes = textsOf(resource.scopes_supported)
  return {
    provider: providerNameOf(typeof issuer === 'string' ? issuer : (authorizationServerAddressOf(resource) ?? '')),
    scopes: resourceScopes.length > 0 ? resourceScopes : textsOf(authorizationServer.scopes_supported),
  }
}
