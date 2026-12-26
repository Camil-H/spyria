import { afterAll, beforeEach, expect, test } from 'bun:test'
import { resetDatabase } from '@spyria/db/postgres'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose'
import { createApp } from '../app.ts'
import { cookieHeaderOf } from '../testing/sign-in.ts'
import { startTestTelemetry } from '../testing/telemetry.ts'
import { acme, alice, bob, globex, queryWith, testAuthSettings, workspaceEventsOf } from '../testing/testing.ts'
import { issueSessionToken } from './session-tokens.ts'
import { openSessions } from './sessions.ts'

const testDatabase = await createTestDatabase()
const otherDatabase = await createTestDatabase()
const { database } = testDatabase

const idpKeys = await generateKeyPair('RS256')
const idpPublicKey = { ...(await exportJWK(idpKeys.publicKey)), kid: 'fake-idp', alg: 'RS256', use: 'sig' }
const idpPostQuantumKeys = await generateKeyPair('ML-DSA-65')
const idpPostQuantumPublicKey = {
  ...(await exportJWK(idpPostQuantumKeys.publicKey)),
  kid: 'fake-idp-ml-dsa',
  alg: 'ML-DSA-65',
  use: 'sig',
}
let nextIdToken = ''
const challengeOfCode = new Map<string, string>()
const s256Of = async (verifier: string) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url')
const idp = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const { pathname, origin } = new URL(request.url)
    if (pathname === '/.well-known/openid-configuration')
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/auth`,
        token_endpoint: `${origin}/token`,
        jwks_uri: `${origin}/keys`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256', 'ML-DSA-65'],
      })
    if (pathname === '/keys') return Response.json({ keys: [idpPublicKey, idpPostQuantumPublicKey] })
    if (pathname !== '/token') return new Response(null, { status: 404 })
    const form = new URLSearchParams(await request.text())
    const challenge = challengeOfCode.get(form.get('code') ?? '')
    if (challenge !== undefined && challenge !== (await s256Of(form.get('code_verifier') ?? '')))
      return Response.json({ error: 'invalid_grant' }, { status: 400 })
    return Response.json({ access_token: 'access', token_type: 'Bearer', id_token: nextIdToken })
  },
})
const idpIssuer = idp.url.origin
const appOrigin = testAuthSettings.appOrigin
const settingsWithIdp = { ...testAuthSettings, oidc: { ...testAuthSettings.oidc, issuer: idpIssuer } }
const app = createApp({ database, ...settingsWithIdp })
const billedApp = createApp({ database, ...settingsWithIdp, billing: 'stripe' })
afterAll(async () => {
  await idp.stop(true)
  await testDatabase.drop()
  await otherDatabase.drop()
}, databaseDropTimeoutMilliseconds)
beforeEach(async () => {
  nextIdToken = ''
  challengeOfCode.clear()
  await resetDatabase(database)
})

const nowInSeconds = () => Math.floor(Date.now() / 1000)

const signIdToken = (claims: JWTPayload) =>
  new SignJWT({
    iss: idpIssuer,
    aud: testAuthSettings.oidc.clientId,
    sub: 'subject-1',
    iat: nowInSeconds(),
    exp: nowInSeconds() + 60,
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'fake-idp' })
    .sign(idpKeys.privateKey)

const startLogin = async (path = '/auth/login', server = app) => {
  const response = await server.request(path)
  const location = new URL(response.headers.get('location') ?? '')
  return {
    status: response.status,
    location,
    cookie: cookieHeaderOf(response),
    state: location.searchParams.get('state') ?? '',
    nonce: location.searchParams.get('nonce') ?? '',
  }
}

const callback = (state: string, cookie: string, server = app) =>
  server.request(`/auth/callback?code=code-1&state=${state}`, { headers: { cookie } })

type IdTokenOf = (nonce: string) => Promise<string>
const signInWith = async (idTokenOf: IdTokenOf, loginPath?: string, server = app) => {
  const login = await startLogin(loginPath, server)
  nextIdToken = await idTokenOf(login.nonce)
  const response = await callback(login.state, login.cookie, server)
  return {
    status: response.status,
    page: await response.text(),
    cookie: cookieHeaderOf(response),
    setCookies: response.headers.getSetCookie(),
  }
}
const subjectOf = (email: string) => `subject-of-${email.toLowerCase()}`
const verifiedEmail = (email: string) => (nonce: string) =>
  signIdToken({ nonce, sub: subjectOf(email), email, email_verified: true })
const signInAs = (email: string, loginPath?: string) => signInWith(verifiedEmail(email), loginPath)

const sessionsOf = async (cookie: string, server = app) =>
  (await (await server.request('/auth/sessions', { headers: { cookie } })).json()) as {
    userId?: string
    sessions: { workspaceId: string; token: string; expiresAt: number }[]
    deployment?: string
    version?: string
    hostImage?: string
  }

const sameAppHeaders = { origin: appOrigin, 'x-spyria-csrf': '1', 'content-type': 'application/json' }
const postAuth = (path: string, cookie: string, body: object, headers: Record<string, string> = sameAppHeaders) =>
  app.request(path, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify(body) })

test('login redirects to the IdP with PKCE, state and nonce', async () => {
  const login = await startLogin()
  expect(login.status).toBe(302)
  expect(login.location.origin).toBe(idpIssuer)
  expect(Object.fromEntries(login.location.searchParams)).toMatchObject({
    client_id: 'spyria',
    redirect_uri: testAuthSettings.oidc.redirectUri,
    response_type: 'code',
    code_challenge_method: 'S256',
  })
  expect(login.location.searchParams.get('code_challenge')?.length).toBeGreaterThan(40)
  expect(login.cookie).toContain('spyria_login=')
})

test('a verified email of a member opens a session in each of their workspaces', async () => {
  const signIn = await signInAs('alice@example.com')
  expect(signIn.status).toBe(200)
  expect(signIn.page).toContain('"status":"signed_in"')
  expect(signIn.page).toContain(JSON.stringify(appOrigin))
  const { userId, sessions } = await sessionsOf(signIn.cookie)
  expect(userId).toBe('member-alice')
  expect(sessions.map(({ workspaceId }) => workspaceId)).toEqual([acme, globex])
  for (const session of sessions) expect((await queryWith(app, session.token)).status).toBe(200)
})

test('an ID token the provider signs with ML-DSA opens the member session', async () => {
  const signIn = await signInWith((nonce) =>
    new SignJWT({ nonce, sub: subjectOf('alice@example.com'), email: 'alice@example.com', email_verified: true })
      .setProtectedHeader({ alg: 'ML-DSA-65', kid: 'fake-idp-ml-dsa' })
      .setIssuer(idpIssuer)
      .setAudience(testAuthSettings.oidc.clientId)
      .setIssuedAt()
      .setExpirationTime(nowInSeconds() + 60)
      .sign(idpPostQuantumKeys.privateKey),
  )
  expect(signIn.status).toBe(200)
  expect(signIn.page).toContain('"status":"signed_in"')
  expect((await sessionsOf(signIn.cookie)).userId).toBe('member-alice')
})

test('a login for one workspace opens only that session', async () => {
  const signIn = await signInAs('alice@example.com', `/auth/login?workspace=${globex}`)
  expect((await sessionsOf(signIn.cookie)).sessions.map((session) => session.workspaceId)).toEqual([globex])
})

test('an email without any membership gets an account that opens no workspace, and nothing to create one', async () => {
  const signIn = await signInAs('nina@example.com')
  expect(signIn.status).toBe(200)
  expect(signIn.page).toContain('"status":"no_workspace"')
  expect(signIn.cookie).not.toContain('spyria_s_')
  expect(signIn.cookie).not.toContain('spyria_account=')
  expect(await database.$client`select 1 from users where email = 'nina@example.com'`).toHaveLength(1)
})

test.each<[string, (nonce: string, previousNonce: string) => Promise<string>]>([
  ['a missing nonce', () => signIdToken({ email: 'alice@example.com', email_verified: true })],
  [
    'a nonce reused from another login',
    (_, previousNonce) => signIdToken({ nonce: previousNonce, email: 'alice@example.com', email_verified: true }),
  ],
  [
    'a wrong issuer',
    (nonce) => signIdToken({ nonce, email: 'alice@example.com', email_verified: true, iss: 'http://localhost:1/evil' }),
  ],
  ['a wrong audience', (nonce) => signIdToken({ nonce, email: 'alice@example.com', email_verified: true, aud: 'x' })],
  [
    'an expired ID token',
    (nonce) => signIdToken({ nonce, email: 'alice@example.com', email_verified: true, exp: nowInSeconds() - 120 }),
  ],
  [
    'an ID token issued in the future',
    (nonce) =>
      signIdToken({
        nonce,
        email: 'alice@example.com',
        email_verified: true,
        iat: nowInSeconds() + 600,
        exp: nowInSeconds() + 660,
      }),
  ],
  [
    'an ID token not valid yet',
    (nonce) => signIdToken({ nonce, email: 'alice@example.com', email_verified: true, nbf: nowInSeconds() + 600 }),
  ],
  [
    'an ID token without its issue time',
    (nonce) => signIdToken({ nonce, email: 'alice@example.com', email_verified: true, iat: undefined }),
  ],
  [
    'a token signed by another key',
    async (nonce) =>
      new SignJWT({ nonce, email: 'alice@example.com', email_verified: true })
        .setProtectedHeader({ alg: 'RS256', kid: 'fake-idp' })
        .setIssuer(idpIssuer)
        .setAudience('spyria')
        .setSubject('subject-1')
        .setIssuedAt()
        .setExpirationTime(nowInSeconds() + 60)
        .sign((await generateKeyPair('RS256')).privateKey),
  ],
])('the callback refuses %s', async (_, idTokenOf) => {
  const previousLogin = await startLogin()
  const signIn = await signInWith((nonce) => idTokenOf(nonce, previousLogin.nonce))
  expect(signIn.status).toBe(400)
  expect(signIn.page).toContain('"status":"failed"')
  expect(signIn.cookie).not.toContain('spyria_s_')
})

test('the callback refuses an address the provider did not confirm, saying so', async () => {
  const signIn = await signInWith((nonce) => signIdToken({ nonce, email: 'alice@example.com', email_verified: false }))
  expect(signIn.status).toBe(403)
  expect(signIn.page).toContain('Your provider did not confirm this address')
  expect(signIn.cookie).not.toContain('spyria_s_')
})

test('the callback refuses a wrong state, a missing login cookie, a tampered login cookie and an authorization response that names another issuer, logging each cause without the token', async () => {
  const telemetry = startTestTelemetry({})
  try {
    const login = await startLogin()
    nextIdToken = await signIdToken({ nonce: login.nonce, email: 'alice@example.com', email_verified: true })
    const tamperedCookie = login.cookie.replace(/spyria_login=([^;]*)/, (_, value) => `spyria_login=x${value}`)
    for (const response of [
      await callback('wrong-state', login.cookie),
      await callback(login.state, ''),
      await callback(login.state, tamperedCookie),
      await app.request(
        `/auth/callback?${new URLSearchParams({ code: 'code-1', state: login.state, iss: 'http://localhost:1/evil' })}`,
        { headers: { cookie: login.cookie } },
      ),
    ]) {
      expect(response.status).toBe(400)
      expect(cookieHeaderOf(response)).not.toContain('spyria_s_')
    }
    const failures = telemetry.lines().filter((line) => line.event === 'auth.callback_failed')
    expect(failures).toHaveLength(4)
    expect(failures.map((failure) => failure['exception.message'])).toEqual([
      expect.stringMatching(/state/i),
      'No sign-in started in this browser is waiting for this answer',
      'No sign-in started in this browser is waiting for this answer',
      expect.stringMatching(/iss/i),
    ])
    expect(telemetry.text()).not.toContain(nextIdToken)
  } finally {
    await telemetry.stop()
  }
})

test('the callback refuses an ID token whose address the provider does not vouch for, saying so', async () => {
  const signIn = await signInWith((nonce) => signIdToken({ nonce, email_verified: true }))
  expect(signIn.status).toBe(400)
  expect(signIn.page).toContain('Your provider gave no email address that Spyria can trust for this sign-in')
  expect(signIn.cookie).not.toContain('spyria_s_')
})

test("the callback sends its login's PKCE verifier, so a code issued to another login is refused by the provider", async () => {
  const victimLogin = await startLogin()
  const attackerLogin = await startLogin()
  challengeOfCode.set('code-1', attackerLogin.location.searchParams.get('code_challenge') ?? '')
  try {
    nextIdToken = await verifiedEmail('alice@example.com')(victimLogin.nonce)
    const injected = await callback(victimLogin.state, victimLogin.cookie)
    expect(injected.status).toBe(400)
    expect(await injected.text()).toContain('"status":"failed"')
    expect(cookieHeaderOf(injected)).not.toContain('spyria_s_')

    nextIdToken = await verifiedEmail('alice@example.com')(attackerLogin.nonce)
    const own = await callback(attackerLogin.state, attackerLogin.cookie)
    expect(await own.text()).toContain('"status":"signed_in"')
  } finally {
    challengeOfCode.clear()
  }
})

test('the API refuses a revoked session at once, even with an unexpired token', async () => {
  const { cookie } = await signInAs('alice@example.com')
  const [acmeSession] = (await sessionsOf(cookie)).sessions
  expect((await postAuth('/auth/logout', cookie, { workspaceId: acme })).status).toBe(204)
  expect((await queryWith(app, acmeSession?.token ?? '')).status).toBe(401)
  expect((await sessionsOf(cookie)).sessions.map((session) => session.workspaceId)).toEqual([globex])
})

test('the API refuses a removed membership at once, even with an unexpired token', async () => {
  await database.$client`insert into users (id, email) values ('member-dana', 'dana@example.com')`
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name) values (${acme}, 'member-dana', 'member', 'Dana')`
  const [danaSession] = (await sessionsOf((await signInAs('dana@example.com')).cookie)).sessions
  expect((await queryWith(app, danaSession?.token ?? '')).status).toBe(200)
  await database.$client`delete from memberships where user_id = 'member-dana'`
  expect((await queryWith(app, danaSession?.token ?? '')).status).toBe(403)
})

test('a token naming another workspace than its session is refused', async () => {
  const [bobInAcme] = await openSessions(database, 'member-bob', acme)
  if (!bobInAcme) throw new Error('Bob has no Acme session')
  const forged = await issueSessionToken(testAuthSettings.tokenSecret, { ...bobInAcme, workspaceId: globex })
  expect((await queryWith(app, forged.token)).status).toBe(403)
  const aliceForged = await issueSessionToken(testAuthSettings.tokenSecret, {
    ...bobInAcme,
    userId: 'member-alice',
    workspaceId: globex,
  })
  expect((await queryWith(app, aliceForged.token)).status).toBe(401)
})

test('session cookies are HttpOnly, SameSite=Lax and host-only on the whole origin, and no other origin may read an answer of /auth', async () => {
  const { cookie, setCookies } = await signInAs('alice@example.com')
  const sessionCookies = setCookies.filter((setCookie) => setCookie.startsWith('spyria_s_'))
  expect(sessionCookies).toHaveLength(2)
  for (const sessionCookie of sessionCookies) {
    const attributes = sessionCookie.split(';').map((attribute) => attribute.trim())
    expect(attributes).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax', 'Path=/']))
    expect(attributes.some((attribute) => attribute.startsWith('Domain='))).toBe(false)
  }

  const preflight = await app.request('/auth/renew', {
    method: 'OPTIONS',
    headers: { origin: 'http://evil.test', 'access-control-request-method': 'POST' },
  })
  const crossOriginRenewal = await postAuth(
    '/auth/renew',
    cookie,
    { workspaceId: acme },
    { ...sameAppHeaders, origin: 'http://evil.test' },
  )
  for (const response of [preflight, crossOriginRenewal])
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
})

test('renewal issues a new token from the session cookie', async () => {
  const { cookie } = await signInAs('alice@example.com')
  const response = await postAuth('/auth/renew', cookie, { workspaceId: acme })
  expect(response.status).toBe(200)
  const renewed = (await response.json()) as { workspaceId: string; token: string; expiresAt: number }
  expect(renewed.workspaceId).toBe(acme)
  expect(renewed.expiresAt).toBeGreaterThan(Date.now() + 14 * 60 * 1000)
  expect((await queryWith(app, renewed.token)).status).toBe(200)
})

test('renewal is refused without the CSRF header, from another origin, without a cookie and after logout', async () => {
  const { cookie } = await signInAs('alice@example.com')
  const { 'x-spyria-csrf': _, ...withoutCsrf } = sameAppHeaders
  expect((await postAuth('/auth/renew', cookie, { workspaceId: acme }, withoutCsrf)).status).toBe(403)
  expect(
    (await postAuth('/auth/renew', cookie, { workspaceId: acme }, { ...sameAppHeaders, origin: 'http://evil.test' }))
      .status,
  ).toBe(403)
  expect((await postAuth('/auth/renew', '', { workspaceId: acme })).status).toBe(401)
  expect((await postAuth('/auth/logout', cookie, { workspaceId: acme }, withoutCsrf)).status).toBe(403)
  expect(
    (await postAuth('/auth/logout', cookie, { workspaceId: acme }, { ...sameAppHeaders, origin: 'http://evil.test' }))
      .status,
  ).toBe(403)
  const { origin: _origin, ...withoutOrigin } = sameAppHeaders
  expect((await postAuth('/auth/logout', cookie, { workspaceId: acme }, withoutOrigin)).status).toBe(403)
  expect((await postAuth('/auth/logout', cookie, { workspaceId: acme })).status).toBe(204)
  expect((await postAuth('/auth/renew', cookie, { workspaceId: acme })).status).toBe(401)
  expect((await postAuth('/auth/renew', cookie, { workspaceId: globex })).status).toBe(200)
})

test("a member sees by device where they are signed in to a workspace, never a session's id, and signs out of it everywhere while their other workspaces and other members stay signed in, without reopening it from them", async () => {
  const firefox = 'Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0'
  const login = await startLogin()
  nextIdToken = await signIdToken({
    nonce: login.nonce,
    sub: subjectOf('alice@example.com'),
    email: 'alice@example.com',
    email_verified: true,
  })
  const signIn = await app.request(`/auth/callback?code=code-1&state=${login.state}`, {
    headers: { cookie: login.cookie, 'user-agent': firefox },
  })
  const laptopCookie = cookieHeaderOf(signIn)
  const { sessions } = await sessionsOf(laptopCookie)
  const laptopInAcme = sessions.find((session) => session.workspaceId === acme)
  const laptopInGlobex = sessions.find((session) => session.workspaceId === globex)
  const [phone] = await openSessions(database, alice, acme, null, 'phone')
  const [bobSession] = await openSessions(database, bob, acme)
  if (!laptopInAcme || !laptopInGlobex || !phone || !bobSession) throw new Error('missing session')
  const phoneToken = (await issueSessionToken(testAuthSettings.tokenSecret, phone)).token
  const bobToken = (await issueSessionToken(testAuthSettings.tokenSecret, bobSession)).token
  const asMember = (path: string, token: string, method = 'GET') =>
    app.request(path, { method, headers: { authorization: `Bearer ${token}` } })

  const listed = await asMember('/auth/active-sessions', laptopInAcme.token)
  const listedText = await listed.text()
  expect(JSON.parse(listedText)).toEqual({
    sessions: [
      { userAgent: 'phone', signedInAt: expect.any(Number), isCurrent: false },
      { userAgent: firefox, signedInAt: expect.any(Number), isCurrent: true },
    ],
  })
  const storedIds = await database.$client<{ id: string }[]>`select id from sessions`
  for (const { id } of storedIds) expect(listedText).not.toContain(id)
  expect((await app.request('/auth/active-sessions')).status).toBe(401)
  expect((await app.request('/auth/sign-out-everywhere', { method: 'POST' })).status).toBe(401)

  const signedOut = await asMember('/auth/sign-out-everywhere', phoneToken, 'POST')
  expect(signedOut.status).toBe(204)
  expect(signedOut.headers.getSetCookie().join()).toContain(`spyria_s_${acme}=;`)
  expect((await queryWith(app, laptopInAcme.token)).status).toBe(401)
  expect((await queryWith(app, phoneToken)).status).toBe(401)
  expect((await postAuth('/auth/renew', laptopCookie, { workspaceId: acme })).status).toBe(401)
  expect((await queryWith(app, laptopInGlobex.token)).status).toBe(200)
  expect((await postAuth('/auth/renew', laptopCookie, { workspaceId: globex })).status).toBe(200)
  expect((await queryWith(app, bobToken)).status).toBe(200)
  expect(
    (await sessionsOf((await signInAs('alice@example.com')).cookie)).sessions.map(({ workspaceId }) => workspaceId),
  ).toEqual([acme, globex])
})

test('a session signed in before its member signed out everywhere is refused once the sign-out commits, and a later sign-in works', async () => {
  const [openedPastTheSignOut] = await openSessions(database, alice, globex)
  if (!openedPastTheSignOut) throw new Error('missing session')
  await database.$client`
    insert into member_sign_outs (workspace_id, user_id, signed_out_at) values (${globex}, ${alice}, now())`
  const openedToken = (await issueSessionToken(testAuthSettings.tokenSecret, openedPastTheSignOut)).token
  expect((await queryWith(app, openedToken)).status).toBe(401)

  const [signedInLater] = await openSessions(database, alice, globex)
  if (!signedInLater) throw new Error('missing session')
  expect(
    (await queryWith(app, (await issueSessionToken(testAuthSettings.tokenSecret, signedInLater)).token)).status,
  ).toBe(200)
})

test('Bob signed in through the IdP has a session in Acme only and learns the release; without a session, no release is told', async () => {
  const { sessions, deployment, version } = await sessionsOf((await signInAs('bob@example.com')).cookie)
  expect(sessions.map((session) => session.workspaceId)).toEqual([acme])
  expect({ deployment, version }).toEqual({ deployment: 'spyria', version: 'dev' })
  expect(await sessionsOf('')).toEqual({ sessions: [] })
})

test('without test hooks the app ignores the spyria_test cookie, the test routes and database claims', async () => {
  const [aliceInOther] = await openSessions(otherDatabase.database, 'member-alice', acme)
  if (!aliceInOther) throw new Error('missing session')
  const testCookie = `spyria_test=${encodeURIComponent(JSON.stringify({ db: otherDatabase.name, user: 'member-alice', tokenSeconds: 1 }))}`
  const cookie = `${testCookie}; spyria_s_${acme}=${aliceInOther.sessionId}`
  expect(await sessionsOf(cookie)).toEqual({ sessions: [] })
  const login = await startLogin()
  const loginWithTestCookie = await app.request('/auth/login', { headers: { cookie: testCookie } })
  expect(loginWithTestCookie.status).toBe(302)
  expect(new URL(loginWithTestCookie.headers.get('location') ?? '').origin).toBe(login.location.origin)
  for (const path of ['/test/sign-in', '/test/token', '/test/release-database'])
    expect((await app.request(`${path}?db=${otherDatabase.name}&user=member-alice`, { method: 'POST' })).status).toBe(
      404,
    )

  const testApp = createApp({ database, ...settingsWithIdp, testDatabaseByName: () => otherDatabase.database })
  const { sessions } = await sessionsOf(cookie, testApp)
  expect(sessions.map((session) => session.workspaceId)).toEqual([acme])
  expect(sessions[0]?.expiresAt).toBeLessThan(Date.now() + 2000)
})

const dexApp = createApp({ database, ...testAuthSettings })
const dexCallbackUrlOf = async (login: Response) => {
  let location = login.headers.get('location') ?? ''
  for (let hop = 0; !location.startsWith(testAuthSettings.oidc.redirectUri); hop++) {
    if (hop === 10) throw new Error(`Dex did not redirect back, last location ${location}`)
    const page = await fetch(location, { redirect: 'manual' })
    location = page.headers.get('location') ?? ''
    if (page.status === 200) {
      const submitted = await fetch(page.url, {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ login: 'alice@example.com', password: 'password' }),
      })
      location = new URL(submitted.headers.get('location') ?? '', page.url).href
    } else location = new URL(location, page.url).href
  }
  return new URL(location)
}

test('signs in through the real Dex form, the first account of a person bound to their address', async () => {
  const login = await dexApp.request('/auth/login')
  const callbackUrl = await dexCallbackUrlOf(login)
  const response = await dexApp.request(`/auth/callback${callbackUrl.search}`, {
    headers: { cookie: cookieHeaderOf(login) },
  })
  expect(await response.text()).toContain('"status":"signed_in"')
  expect((await sessionsOf(cookieHeaderOf(response), dexApp)).sessions.map((session) => session.workspaceId)).toEqual([
    acme,
    globex,
  ])
})

test("Dex refuses a code replayed into another login, whose PKCE verifier does not match the code's challenge", async () => {
  const codeOwnerLogin = await dexApp.request('/auth/login')
  const code = (await dexCallbackUrlOf(codeOwnerLogin)).searchParams.get('code') ?? ''
  const victimLogin = await dexApp.request('/auth/login')
  const victimState = new URL(victimLogin.headers.get('location') ?? '').searchParams.get('state') ?? ''
  const response = await dexApp.request(`/auth/callback?${new URLSearchParams({ code, state: victimState })}`, {
    headers: { cookie: cookieHeaderOf(victimLogin) },
  })
  expect(response.status).toBe(400)
  expect(await response.text()).toContain('"status":"failed"')
  expect(cookieHeaderOf(response)).not.toContain('spyria_s_')
})

const membershipsOf = async (email: string) => [
  ...(await database.$client`
    select memberships.workspace_id, role, display_name, removed_at
    from memberships join users on users.id = memberships.user_id where users.email = ${email}
    order by memberships.workspace_id`),
]
const userIdOf = async (email: string) =>
  (await database.$client<{ id: string }[]>`select id from users where email = ${email}`).map(({ id }) => id)
const invite = (
  workspaceId: string,
  email: string,
  { role = 'member', expiresIn = '7 days', isRevoked = false } = {},
) =>
  database.$client`
    insert into invitations (workspace_id, id, email, role, invited_by, created_at, expires_at, revoked_at)
    values (${workspaceId}, ${crypto.randomUUID()}, ${email}, ${role}, ${alice}, now(), now() + ${expiresIn}::interval,
      case when ${isRevoked} then now() end)`
const signInNamed = (email: string, name?: string) =>
  signInWith((nonce) =>
    signIdToken({ nonce, sub: subjectOf(email), email, email_verified: true, ...(name && { name }) }),
  )

test('a first verified sign-in creates the user named by the name claim and joins every workspace inviting the email, whatever its case', async () => {
  await invite(acme, 'pat@example.com', { role: 'admin' })
  await invite(globex, 'pat@example.com')
  const signIn = await signInNamed('PAT@example.COM', 'Pat Doe')
  expect(signIn.page).toContain('"status":"signed_in"')
  const { userId, sessions } = await sessionsOf(signIn.cookie)
  expect(await userIdOf('pat@example.com')).toEqual([String(userId)])
  expect(sessions.map((session) => session.workspaceId)).toEqual([acme, globex])
  expect(await membershipsOf('pat@example.com')).toEqual([
    { workspace_id: acme, role: 'admin', display_name: 'Pat Doe', removed_at: null },
    { workspace_id: globex, role: 'member', display_name: 'Pat Doe', removed_at: null },
  ])
  expect(
    [...(await database.$client`select accepted_at from invitations where email = 'pat@example.com'`)].every(
      (invitation) => invitation.accepted_at !== null,
    ),
  ).toBe(true)
  expect(await workspaceEventsOf(database)).toEqual([
    {
      type: 'member.joined',
      actorId: String(userId),
      payload: { memberId: String(userId), role: 'admin', invitationId: expect.any(String) },
    },
  ])
  expect((await signInNamed('pat@example.com', 'Pat Doe')).page).toContain('"status":"signed_in"')
  expect(await userIdOf('pat@example.com')).toEqual([String(userId)])
})

test('an expired or revoked invite is not accepted and opens no workspace; without a name claim the email names the member', async () => {
  await invite(acme, 'quinn@example.com', { expiresIn: '-1 second' })
  await invite(globex, 'quinn@example.com', { isRevoked: true })
  const refused = await signInNamed('quinn@example.com', 'Quinn')
  expect(refused.page).toContain('"status":"no_workspace"')
  expect(refused.cookie).not.toContain('spyria_s_')
  expect(await membershipsOf('quinn@example.com')).toEqual([])
  expect(
    await database.$client`select 1 from invitations where email = 'quinn@example.com' and accepted_at is not null`,
  ).toHaveLength(0)
  await invite(acme, 'rae.lee@example.com')
  expect((await signInNamed('Rae.Lee@example.com')).page).toContain('"status":"signed_in"')
  expect(await membershipsOf('rae.lee@example.com')).toEqual([
    { workspace_id: acme, role: 'member', display_name: 'rae.lee', removed_at: null },
  ])
})

test('As someone invited to a free workspace that already has its 5 members, my sign-in is refused with the plan named and my invite stays pending', async () => {
  await database.$client`
    insert into users (id, email) values ('user-dana', 'dana@example.com'), ('user-eve', 'eve@example.com')`
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name)
    values (${acme}, 'user-dana', 'member', 'Dana'), (${acme}, 'user-eve', 'member', 'Eve')`
  await database.$client`insert into workspace_plans (workspace_id, plan, changed_at) values (${acme}, 'starter', now())`
  await invite(acme, 'sam@example.com')
  const refused = await signInWith(verifiedEmail('sam@example.com'), undefined, billedApp)
  expect(refused.status).toBe(403)
  expect(refused.page).toContain('has the 5 members of the free plan, so you cannot join it yet.')
  expect(refused.cookie).not.toContain('spyria_s_')
  expect(await membershipsOf('sam@example.com')).toEqual([])
  expect(
    await database.$client`select 1 from invitations where email = 'sam@example.com' and accepted_at is null`,
  ).toHaveLength(1)
  expect((await signInAs('sam@example.com')).page).toContain('"status":"signed_in"')
})

test('a removed member signs in to nothing, and a new invite reactivates the same membership with its role and name', async () => {
  await database.$client`update memberships set removed_at = now() where workspace_id = ${acme} and user_id = ${bob}`
  const refused = await signInAs('bob@example.com')
  expect(refused.page).toContain('"status":"no_workspace"')
  expect(refused.cookie).not.toContain('spyria_s_')
  await invite(acme, 'bob@example.com', { role: 'admin' })
  expect((await signInNamed('bob@example.com', 'Samuel')).page).toContain('"status":"signed_in"')
  expect(await userIdOf('bob@example.com')).toEqual([bob])
  expect(await membershipsOf('bob@example.com')).toEqual([
    { workspace_id: acme, role: 'admin', display_name: 'Bob', removed_at: null },
  ])
  expect((await workspaceEventsOf(database)).at(-1)).toMatchObject({ type: 'member.joined', actorId: bob })
})

test('a member of only a suspended workspace is told it is suspended and gets no session, and signs in again once it is resumed', async () => {
  await database.$client`update workspaces set suspended_at = now() where workspace_id = ${acme}`
  const refused = await signInAs('bob@example.com')
  expect(refused.page).toContain('"status":"refused"')
  expect(refused.page).toContain(
    'Acme is suspended: nobody can sign in to it until the people who run this Spyria turn it back on. Nothing in it is erased.',
  )
  expect(refused.cookie).not.toContain('spyria_s_')
  await database.$client`update workspaces set suspended_at = null where workspace_id = ${acme}`
  expect((await signInAs('bob@example.com')).page).toContain('"status":"signed_in"')
})

test("an account session learns the name of each of its member's workspaces, even one that enforces SSO, and nothing else of it; a session through a workspace's own provider learns only that workspace", async () => {
  await database.$client`
    update workspaces set setup_commands = '[{"name":"token","command":"echo secret-token"}]'::jsonb
    where workspace_id = ${globex}`
  await database.$client`
    insert into workspace_sso (workspace_id, preset, issuer, client_id, encrypted_client_secret, updated_at)
    values (${globex}, 'oidc', 'https://idp.example.com', 'spyria-globex', 'sealed-secret', now())`
  const response = await app.request('/auth/sessions', {
    headers: { cookie: (await signInAs('alice@example.com')).cookie },
  })
  const body = await response.text()
  const { sessions, workspaces } = JSON.parse(body) as {
    sessions: { workspaceId: string }[]
    workspaces: { workspaceId: string; name: string }[]
  }
  expect(sessions.map(({ workspaceId }) => workspaceId)).toEqual([acme])
  expect(workspaces).toEqual([
    { workspaceId: acme, name: 'Acme' },
    { workspaceId: globex, name: 'Globex' },
  ])
  expect(body).not.toContain('secret-token')

  const [ssoSession] = await openSessions(database, alice, globex, globex)
  if (!ssoSession) throw new Error('missing session')
  const ssoCookie = `spyria_s_${globex}=${ssoSession.sessionId}`
  const ssoSessions = (await (await app.request('/auth/sessions', { headers: { cookie: ssoCookie } })).json()) as {
    workspaces: { workspaceId: string }[]
  }
  expect(ssoSessions.workspaces.map(({ workspaceId }) => workspaceId)).toEqual([globex])
})
