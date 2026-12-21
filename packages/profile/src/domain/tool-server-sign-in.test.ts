import { expect, test } from 'bun:test'
import {
  challengeScopesOf,
  metadataAddressesOf,
  organizationClientNeedOf,
  providerNameOf,
  registeredClientOf,
  registrationEndpointOf,
  resourceMetadataAddressOf,
  signInClientRegistrationOf,
  signInScopesOf,
} from './tool-server-sign-in.ts'

const resource = {
  resource: 'https://gmailmcp.googleapis.com/mcp/v1',
  authorization_servers: ['https://accounts.google.com'],
  scopes_supported: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
}
const google = {
  issuer: 'https://accounts.google.com',
  authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_endpoint: 'https://oauth2.googleapis.com/token',
  scopes_supported: ['openid', 'email'],
}

test('an authorization server that registers apps itself needs no organization client', () => {
  expect(
    organizationClientNeedOf({
      resource,
      authorizationServer: { ...google, registration_endpoint: 'https://accounts.google.com/register' },
    }),
  ).toBeUndefined()
})

test("an authorization server without registration needs the organization's client, for every scope the server offers", () => {
  expect(organizationClientNeedOf({ resource, authorizationServer: google })).toEqual({
    provider: 'Google',
    scopes: resource.scopes_supported,
  })
})

test('client metadata documents alone still need a client, as the gateway does not use them', () => {
  expect(
    organizationClientNeedOf({
      resource,
      authorizationServer: { ...google, client_id_metadata_document_supported: true },
    }),
  ).toMatchObject({ provider: 'Google' })
})

test("without the server's scopes, the authorization server's are asked for; the provider falls back to the advertised address", () => {
  expect(
    organizationClientNeedOf({
      resource: { authorization_servers: ['https://login.salesforce.com'] },
      authorizationServer: { scopes_supported: ['api', 'refresh_token'] },
    }),
  ).toEqual({ provider: 'Salesforce', scopes: ['api', 'refresh_token'] })
})

test.each([
  ['https://accounts.google.com', 'Google'],
  ['https://login.microsoftonline.com/common/v2.0', 'Microsoftonline'],
  ['https://auth.example.co.uk', 'Example'],
  ['https://sso.example.io', 'Example'],
  ['http://localhost:4883', 'localhost'],
  ['http://10.0.0.7', '10.0.0.7'],
])('the provider of %s reads %s', (address, provider) => {
  expect(providerNameOf(address)).toBe(provider)
})

test("a server's challenge names where its metadata is", () => {
  expect(
    resourceMetadataAddressOf(
      'Bearer error="invalid_token", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
    ),
  ).toBe('https://mcp.example.com/.well-known/oauth-protected-resource/mcp')
  expect(resourceMetadataAddressOf('Bearer realm="mcp"')).toBeUndefined()
  expect(resourceMetadataAddressOf(null)).toBeUndefined()
})

test('metadata is looked for at the path-aware address first, then the root', () => {
  expect(metadataAddressesOf('https://gmailmcp.googleapis.com/mcp/v1', 'oauth-protected-resource')).toEqual([
    'https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1',
    'https://gmailmcp.googleapis.com/mcp/v1/.well-known/oauth-protected-resource',
    'https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource',
  ])
  expect(metadataAddressesOf('https://accounts.google.com', 'openid-configuration')).toEqual([
    'https://accounts.google.com/.well-known/openid-configuration',
  ])
})

test('Spyria registers under its own name, for the address the gateway sends members back to and the scopes the server offers', () => {
  const stripe = {
    resource: { resource: 'https://mcp.stripe.com', scopes_supported: ['mcp'] },
    authorizationServer: {
      issuer: 'https://access.stripe.com/mcp',
      registration_endpoint: 'https://access.stripe.com/mcp/oauth2/register',
    },
  }
  expect(registrationEndpointOf(stripe)).toBe('https://access.stripe.com/mcp/oauth2/register')
  expect(registrationEndpointOf({ resource, authorizationServer: google })).toBeUndefined()
  expect(signInClientRegistrationOf('https://spyria.example/gateway-oauth/api/oauth/callback', ['mcp'])).toEqual({
    client_name: 'Spyria',
    redirect_uris: ['https://spyria.example/gateway-oauth/api/oauth/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: 'mcp',
  })
  expect(signInClientRegistrationOf('https://spyria.example/callback', [])).not.toHaveProperty('scope')
})

test('a registration answer gives a client only with a client id, and a public client has an empty secret', () => {
  expect(registeredClientOf({ client_id: 'c1', client_secret: 's1' })).toEqual({ clientId: 'c1', clientSecret: 's1' })
  expect(registeredClientOf({ client_id: 'c1' })).toEqual({ clientId: 'c1', clientSecret: '' })
  expect(registeredClientOf({ client_id: '' })).toBeUndefined()
  expect(registeredClientOf({ error: 'invalid_client_metadata' })).toBeUndefined()
  expect(registeredClientOf(null)).toBeUndefined()
})

test('the scopes a server names in its sign-in challenge are read, quoted or not, as the gateway reads them', () => {
  expect(
    challengeScopesOf(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource", scope="mcp:tools  mcp:read"',
    ),
  ).toEqual(['mcp:tools', 'mcp:read'])
  expect(challengeScopesOf('Bearer realm="mcp", scope=mcp:tools')).toEqual(['mcp:tools'])
  expect(challengeScopesOf('Bearer error="insufficient_scope", Scope="files"')).toEqual(['files'])
  expect(challengeScopesOf('Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource"')).toEqual(
    [],
  )
  expect(challengeScopesOf('Bearer noscope="x"')).toEqual([])
  expect(challengeScopesOf(null)).toEqual([])
})

test("the scopes asked for are the challenge's first, then the server's, then the authorization server's, as the gateway would ask for", () => {
  const authorizationServer = { scopes_supported: ['openid', 'profile', 'admin', 'mcp:tools'] }
  expect(signInScopesOf({ resource: {}, authorizationServer, challengeScopes: ['mcp:tools'] })).toEqual(['mcp:tools'])
  expect(
    signInScopesOf({ resource: { scopes_supported: ['read'] }, authorizationServer, challengeScopes: ['mcp:tools'] }),
  ).toEqual(['mcp:tools'])
  expect(
    signInScopesOf({ resource: { scopes_supported: ['read'] }, authorizationServer, challengeScopes: [] }),
  ).toEqual(['read'])
  expect(signInScopesOf({ resource: {}, authorizationServer })).toEqual(['openid', 'profile', 'admin', 'mcp:tools'])
  expect(
    organizationClientNeedOf({ resource, authorizationServer: google, challengeScopes: ['gmail.readonly'] }),
  ).toEqual({
    provider: 'Google',
    scopes: ['gmail.readonly'],
  })
})
