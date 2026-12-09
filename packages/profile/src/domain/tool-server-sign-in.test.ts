import { expect, test } from 'bun:test'
import {
  metadataAddressesOf,
  organizationClientNeedOf,
  providerNameOf,
  resourceMetadataAddressOf,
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
