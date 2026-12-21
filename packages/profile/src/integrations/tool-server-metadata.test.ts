import { expect, test } from 'bun:test'
import { readSignInMetadata, registerSignInClient } from './tool-server-metadata.ts'

const challengedServer = (wwwAuthenticate: string) => {
  const registrations: unknown[] = []
  const fetchFromToolServer = async (address: string, init: RequestInit) => {
    const { pathname } = new URL(address)
    if (pathname === '/mcp')
      return new Response(null, { status: 401, headers: { 'www-authenticate': wwwAuthenticate } })
    if (pathname === '/.well-known/oauth-protected-resource/mcp')
      return Response.json({ resource: 'https://mcp.test/mcp', authorization_servers: ['https://auth.test'] })
    if (address === 'https://auth.test/.well-known/oauth-authorization-server')
      return Response.json({
        issuer: 'https://auth.test',
        registration_endpoint: 'https://auth.test/register',
        scopes_supported: ['openid', 'profile', 'admin', 'mcp:tools'],
      })
    if (address === 'https://auth.test/register') {
      registrations.push(JSON.parse(String(init.body)))
      return Response.json({ client_id: 'spyria-client' }, { status: 201 })
    }
    return new Response('not found', { status: 404 })
  }
  return { registrations, fetchFromToolServer }
}

test("Spyria registers for the scopes the server's sign-in challenge names, not every scope its provider offers", async () => {
  const { registrations, fetchFromToolServer } = challengedServer('Bearer realm="mcp", scope="mcp:tools"')
  const metadata = await readSignInMetadata(fetchFromToolServer, 'https://mcp.test/mcp', 1_000)
  expect(metadata?.challengeScopes).toEqual(['mcp:tools'])
  if (!metadata) throw new Error('The sign-in metadata was expected to be read')
  expect(await registerSignInClient(fetchFromToolServer, metadata, 'https://spyria.test/callback', 1_000)).toEqual({
    clientId: 'spyria-client',
    clientSecret: '',
    scopes: ['mcp:tools'],
  })
  expect(registrations).toEqual([expect.objectContaining({ client_name: 'Spyria', scope: 'mcp:tools' })])
})

test("without scopes in the challenge, Spyria registers for the provider's scopes, as the gateway would", async () => {
  const { registrations, fetchFromToolServer } = challengedServer('Bearer realm="mcp"')
  const metadata = await readSignInMetadata(fetchFromToolServer, 'https://mcp.test/mcp', 1_000)
  expect(metadata?.challengeScopes).toEqual([])
  if (!metadata) throw new Error('The sign-in metadata was expected to be read')
  await registerSignInClient(fetchFromToolServer, metadata, 'https://spyria.test/callback', 1_000)
  expect(registrations).toEqual([expect.objectContaining({ scope: 'openid profile admin mcp:tools' })])
})
