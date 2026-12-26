import { createSingleflight, DomainError, withRetries } from '@spyria/kernel'
import { createRemoteJWKSet, customFetch, decodeJwt, type JWTPayload, jwtVerify } from 'jose'
import * as oauth from 'oauth4webapi'

export type ProviderFetch = (url: string, init: RequestInit) => Promise<Response>

export type OidcSettings = { issuer: string; clientId: string; redirectUri: string }
type EmailRefusal = 'unconfirmed' | 'untrusted'
type EmailClaim = { email: string; refusal?: undefined } | { email?: undefined; refusal: EmailRefusal }
export class EmailRefused extends DomainError {
  constructor(readonly refusal: EmailRefusal) {
    super('email_refused', `The ID token carries no trusted email for this login: ${refusal}`)
  }
}
type ClientSettings = OidcSettings & {
  clientSecret?: string
  emailOf?: (claims: JWTPayload) => EmailClaim
  subjectOf?: (claims: JWTPayload) => string | undefined
  canBindByEmailOf?: (claims: JWTPayload) => boolean
  isIssuerPerTenant?: boolean
  providerFetch?: ProviderFetch
}
type LoginState = { state: string; nonce: string; codeVerifier: string }

const idTokenAlgorithms = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
  'ML-DSA-44',
  'ML-DSA-65',
  'ML-DSA-87',
]
const idTokenClockToleranceSeconds = 30
const idTokenMaxAgeSeconds = 60 * 60
const providerTimeoutMilliseconds = 10_000
const tenantPlaceholder = '{tenantid}'
const tenantIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const discoveriesInFlight = createSingleflight<oauth.AuthorizationServer>()

const insecureOptionOf = (issuerUrl: URL) => ({ [oauth.allowInsecureRequests]: issuerUrl.protocol === 'http:' })

export const discoverIssuer = (issuer: string, providerFetch: ProviderFetch = fetch) =>
  discoveriesInFlight(`issuer ${issuer}`, async () => {
    const issuerUrl = new URL(issuer)
    const response = await oauth.discoveryRequest(issuerUrl, {
      algorithm: 'oidc',
      ...insecureOptionOf(issuerUrl),
      [oauth.customFetch]: (url, options) =>
        withRetries((signal) => providerFetch(url, { ...options, signal }), {
          timeoutMilliseconds: providerTimeoutMilliseconds,
        }),
    })
    return oauth.processDiscoveryResponse(issuerUrl, response)
  })

const discoverPerTenantIssuer = (issuer: string) =>
  discoveriesInFlight(`tenant issuer ${issuer}`, async () => {
    const response = await withRetries((signal) => fetch(`${issuer}/.well-known/openid-configuration`, { signal }), {
      timeoutMilliseconds: providerTimeoutMilliseconds,
    })
    if (!response.ok) throw new Error(`The discovery of ${issuer} answered ${response.status}`)
    const server = (await response.json()) as oauth.AuthorizationServer
    if (server.issuer !== `${new URL(issuer).origin}/${tenantPlaceholder}/v2.0`)
      throw new Error(`${issuer} does not name an issuer per tenant`)
    return server
  })

const tenantIssuerOf = async (server: oauth.AuthorizationServer, tokenResponse: Response) => {
  const { id_token: idToken } = (await tokenResponse.json()) as { id_token?: string }
  const { tid } = decodeJwt(idToken ?? '')
  if (typeof tid !== 'string' || !tenantIdPattern.test(tid)) throw new Error('The ID token names no tenant')
  return server.issuer.replace(tenantPlaceholder, tid)
}

const notDeniedEmailOf = (claims: JWTPayload): EmailClaim => {
  if (typeof claims.email !== 'string') return { refusal: 'untrusted' }
  return claims.email_verified === false ? { refusal: 'unconfirmed' } : { email: claims.email }
}

export const createOidc = ({
  issuer,
  clientId,
  redirectUri,
  clientSecret,
  emailOf = notDeniedEmailOf,
  subjectOf = (claims) => claims.sub,
  canBindByEmailOf = () => true,
  isIssuerPerTenant = false,
  providerFetch = fetch,
}: ClientSettings) => {
  const client: oauth.Client = { client_id: clientId }
  const clientAuthentication = clientSecret ? oauth.ClientSecretPost(clientSecret) : oauth.None()
  let discovery: Promise<{ server: oauth.AuthorizationServer; keys: ReturnType<typeof createRemoteJWKSet> }> | undefined
  const discover = () => {
    discovery ??= (isIssuerPerTenant ? discoverPerTenantIssuer(issuer) : discoverIssuer(issuer, providerFetch))
      .then((server) => ({
        server,
        keys: createRemoteJWKSet(new URL(server.jwks_uri ?? ''), { [customFetch]: providerFetch }),
      }))
      .catch((error) => {
        discovery = undefined
        throw error
      })
    return discovery
  }
  return {
    authorizationUrl: async (loginHint?: string) => {
      const { server } = await discover()
      const login: LoginState = {
        state: oauth.generateRandomState(),
        nonce: oauth.generateRandomNonce(),
        codeVerifier: oauth.generateRandomCodeVerifier(),
      }
      const url = new URL(server.authorization_endpoint ?? '')
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        code_challenge: await oauth.calculatePKCECodeChallenge(login.codeVerifier),
        code_challenge_method: 'S256',
        state: login.state,
        nonce: login.nonce,
        ...(loginHint && { login_hint: loginHint }),
      }).toString()
      return { url: url.href, login }
    },
    verifiedIdentityOf: async (callbackUrl: URL, login: LoginState) => {
      const { server, keys } = await discover()
      const parameters = oauth.validateAuthResponse(server, client, callbackUrl, login.state)
      const response = await oauth.authorizationCodeGrantRequest(
        server,
        client,
        clientAuthentication,
        parameters,
        redirectUri,
        login.codeVerifier,
        {
          ...insecureOptionOf(new URL(issuer)),
          signal: AbortSignal.timeout(providerTimeoutMilliseconds),
          [oauth.customFetch]: providerFetch,
        },
      )
      const tokenServer = isIssuerPerTenant
        ? { ...server, issuer: await tenantIssuerOf(server, response.clone()) }
        : server
      const result = await oauth.processAuthorizationCodeResponse(tokenServer, client, response, {
        expectedNonce: login.nonce,
        requireIdToken: true,
      })
      const { payload } = await jwtVerify(result.id_token ?? '', keys, {
        issuer: tokenServer.issuer,
        audience: clientId,
        algorithms: idTokenAlgorithms,
        clockTolerance: idTokenClockToleranceSeconds,
        maxTokenAge: idTokenMaxAgeSeconds,
      })
      const claimed = emailOf(payload)
      const subject = subjectOf(payload)
      if (payload.nonce !== login.nonce || typeof subject !== 'string' || subject === '')
        throw new Error('The ID token carries no trusted subject for this login')
      if (claimed.refusal === 'untrusted') throw new EmailRefused(claimed.refusal)
      const legacySubject = typeof payload.sub === 'string' && payload.sub !== subject ? payload.sub : undefined
      return {
        confirmedEmail: claimed.email ?? null,
        name: payload.name,
        issuer: tokenServer.issuer,
        subject,
        legacySubject,
        canBindByEmail: canBindByEmailOf(payload),
      }
    },
  }
}

export type Oidc = ReturnType<typeof createOidc>
