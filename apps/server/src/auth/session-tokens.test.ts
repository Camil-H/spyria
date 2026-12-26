import { expect, test } from 'bun:test'
import type { SignedInThrough } from '@spyria/kernel'
import { SignJWT, UnsecuredJWT } from 'jose'
import { createSessionAuthenticator, issueSessionToken, type SessionClaims } from './session-tokens.ts'

const secret = 'unit-test-secret'
const aliceInAcme: SessionClaims = {
  userId: 'member-alice',
  workspaceId: 'workspace-acme',
  sessionId: 'session-1',
}
const revokedSessionIds = new Set(['session-revoked'])
const signedInThroughBySessionId = new Map<string, SignedInThrough>([
  ['session-sso', 'workspace sso'],
  ['session-claimed', 'claimed domain'],
])
const authenticate = createSessionAuthenticator(secret, async ({ workspaceId, userId, sessionId }) =>
  workspaceId === aliceInAcme.workspaceId && userId === aliceInAcme.userId
    ? {
        hasLiveSession: !revokedSessionIds.has(sessionId),
        signedInThrough: signedInThroughBySessionId.get(sessionId) ?? 'account',
      }
    : undefined,
)
const nowInSeconds = () => Math.floor(Date.now() / 1000)
const claimsOf = (workspace: string) => ({ workspaceId: workspace, sid: 'session-1' })
const signed = (workspace: string, expiresAt: number, signingSecret = secret, algorithm = 'HS512') =>
  new SignJWT(claimsOf(workspace))
    .setProtectedHeader({ alg: algorithm })
    .setSubject(aliceInAcme.userId)
    .setExpirationTime(expiresAt)
    .sign(new TextEncoder().encode(signingSecret))
const bearer = (token: string) => `Bearer ${token}`
const issued = async (claims: SessionClaims) => (await issueSessionToken(secret, claims)).token

test('accepts an issued token and builds the context from the membership', async () => {
  expect(await authenticate(bearer(await issued(aliceInAcme)))).toMatchObject({
    status: 200,
    context: { userId: aliceInAcme.userId, workspaceId: aliceInAcme.workspaceId },
  })
})

test.each([
  ['session-1', 'account'],
  ['session-sso', 'workspace sso'],
  ['session-claimed', 'claimed domain'],
] as const)(
  'tells an account session from one opened through a workspace provider, trusted for a claimed domain or not: %s is %p',
  async (sessionId, signedInThrough) => {
    expect(await authenticate(bearer(await issued({ ...aliceInAcme, sessionId })))).toMatchObject({
      context: { signedInThrough },
    })
  },
)

test('issues a token with its expiry for the client', async () => {
  const session = await issueSessionToken(secret, aliceInAcme, { lifetimeSeconds: 60 })
  expect(session).toMatchObject({ workspaceId: aliceInAcme.workspaceId })
  expect(session.expiresAt).toBeGreaterThan(Date.now() + 55_000)
  expect(session.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000)
})

test('accepts a token expired within the 5 second clock tolerance', async () => {
  expect((await authenticate(bearer(await signed(aliceInAcme.workspaceId, nowInSeconds() - 3)))).status).toBe(200)
})

const tamperedToken = async () => {
  const [header, , signature] = (await issued(aliceInAcme)).split('.')
  const tamperedPayload = Buffer.from(
    JSON.stringify({ ...claimsOf('workspace-globex'), sub: aliceInAcme.userId, exp: nowInSeconds() + 60 }),
  ).toString('base64url')
  return `${header}.${tamperedPayload}.${signature}`
}
const unsignedToken = async () =>
  new UnsecuredJWT(claimsOf(aliceInAcme.workspaceId))
    .setSubject(aliceInAcme.userId)
    .setExpirationTime(nowInSeconds() + 60)
    .encode()

test.each([
  ['expired beyond the clock tolerance', () => signed(aliceInAcme.workspaceId, nowInSeconds() - 10)],
  ['signed with another secret', () => signed(aliceInAcme.workspaceId, nowInSeconds() + 60, 'another-secret')],
  [
    'signed with HS256 under the right secret, since only HS512 is accepted',
    () => signed(aliceInAcme.workspaceId, nowInSeconds() + 60, secret, 'HS256'),
  ],
  ['whose payload was tampered with', tamperedToken],
  ['unsigned with alg none', unsignedToken],
  ['whose session was revoked', () => issued({ ...aliceInAcme, sessionId: 'session-revoked' })],
])('refuses with 401 a token %s', async (_, tokenOf) => {
  expect(await authenticate(bearer(await tokenOf()))).toEqual({ status: 401 })
})

test.each([undefined, '', 'Bearer', 'Basic abc', 'Bearer not-a-jwt'])(
  'refuses the authorization header %p',
  async (header) => {
    expect(await authenticate(header)).toEqual({ status: 401 })
  },
)

test('refuses with 403 a valid token for a workspace without membership', async () => {
  expect(await authenticate(bearer(await issued({ ...aliceInAcme, workspaceId: 'workspace-globex' })))).toEqual({
    status: 403,
  })
})
