import { afterAll, beforeEach, expect, test } from 'bun:test'
import type { JWTPayload } from 'jose'
import { createApp } from '../app.ts'
import { rateBudgets } from '../rate-limits.ts'
import { type FakeIdp, startFakeIdp } from '../testing/fake-idp.ts'
import { fakeIdpSignInOf } from '../testing/sign-in.ts'
import { openSharedTestApp, requestMutationWith, testAuthSettings, workspaceEventsOf } from '../testing/testing.ts'
import { createSecretBox, secretsKeyringOf } from './secret-box.ts'
import { issueSessionToken } from './session-tokens.ts'
import { openSessions } from './sessions.ts'
import { confirmSsoSettings } from './sso.ts'

const { database } = await openSharedTestApp()
const secretsKeyring = secretsKeyringOf('domain-claims-integration-secrets-key-0123')
const txtRecordsByDomain = new Map<string, string[][]>()
const accountIdp = await startFakeIdp()
const umbrellaIdp = await startFakeIdp()
const tyrellIdp = await startFakeIdp()
accountIdp.clientSecrets['spyria-accounts'] = 'accounts-secret'
const app = createApp({
  database,
  ...testAuthSettings,
  authMode: 'sso',
  secretsKeyring,
  instanceSignInApps: {
    oidc: { issuer: accountIdp.issuer, clientId: 'spyria-accounts', clientSecret: 'accounts-secret' },
  },
  resolveTxt: async (domain) => txtRecordsByDomain.get(domain) ?? [],
})
afterAll(async () => {
  for (const idp of [accountIdp, umbrellaIdp, tyrellIdp]) await idp.server.stop(true)
})

const ana = 'member-ana'
const ben = 'member-ben'
const carl = 'member-carl'
const dee = 'member-dee'
const { addWorkspace, enforceSso, callbackAfter } = fakeIdpSignInOf({ database, secretsKeyring, app })

beforeEach(async () => {
  await openSharedTestApp()
  txtRecordsByDomain.clear()
  await database.$client`
    insert into users (id, email) values (${ana}, 'ana@umbrella.com'), (${ben}, 'ben@umbrella.com'),
      (${carl}, 'carl@gmail.com'), (${dee}, 'dee@tyrell.com')`
  await addWorkspace('umbrella', ana, [carl])
  await enforceSso('umbrella', umbrellaIdp)
  await addWorkspace('side', ben, [carl])
  await addWorkspace('tyrell', dee, [ben])
  await enforceSso('tyrell', tyrellIdp)
})

const tokenThrough = async (workspaceId: string, userId: string, providerWorkspaceId: string | null) => {
  const [session] = await openSessions(database, userId, workspaceId, providerWorkspaceId)
  if (!session) throw new Error(`${userId} has no session in ${workspaceId} through ${providerWorkspaceId}`)
  return (await issueSessionToken(testAuthSettings.tokenSecret, session)).token
}
const requestAs = async (token: string, path: string, body?: object) => {
  const response = await app.request(path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  return {
    status: response.status,
    body: (await response.json().catch(() => ({}))) as {
      claims?: { domain: string; record: string; isVerified: boolean }[]
      isOpen?: boolean
      error?: string
      message?: string
    },
  }
}
const claimAs = async (workspaceId: string, userId: string, action: '' | '/verify' | '/release', domain: string) =>
  requestAs(await tokenThrough(workspaceId, userId, workspaceId), `/api/domain-claims${action}`, { domain })
const sessionRowsOf = async (...userIds: string[]) => [
  ...(await database.$client`
    select distinct workspace_id as "workspaceId", user_id as "userId", provider_workspace_id as "providerWorkspaceId"
    from sessions where user_id in ${database.$client(userIds)} order by workspace_id, user_id`),
]
const claimsOf = async (workspaceId: string) => [
  ...(await database.$client`
    select domain, verified_at is not null as "isVerified" from domain_claims
    where workspace_id = ${workspaceId} order by domain`),
]
const claimAndVerify = async (workspaceId: string, userId: string, domain: string) => {
  const record = (await claimAs(workspaceId, userId, '', domain)).body.claims?.find(
    (claim) => claim.domain === domain,
  )?.record
  txtRecordsByDomain.set(domain, [[record ?? '']])
  return claimAs(workspaceId, userId, '/verify', domain)
}
const claimUmbrella = () => claimAndVerify('umbrella', ana, 'umbrella.com')
const openBenSessionThroughTyrell = () => openSessions(database, ben, 'tyrell', 'tyrell')

const signInThrough = async (idp: FakeIdp, loginQuery: string, claims: JWTPayload) => {
  const started = await app.request(`/auth/login?${loginQuery}`)
  const location = new URL(started.headers.get('location') ?? 'http://nowhere.invalid')
  if (location.origin !== idp.origin) return { status: started.status, page: await started.text(), workspaceIds: [] }
  const { status, page, sessions } = await callbackAfter(idp, started, claims)
  return { status, page, workspaceIds: sessions.map(({ workspaceId }) => workspaceId).toSorted() }
}
const providersOf = async (email: string) =>
  ((await (await app.request(`/auth/providers?email=${encodeURIComponent(email)}`)).json()) as { providers: unknown[] })
    .providers
const accountProvider = { id: 'oidc', kind: 'oidc', isWorkspaceSso: false }
const inviteAs = async (workspaceId: string, userId: string, email: string) =>
  requestMutationWith(app, await tokenThrough(workspaceId, userId, 'umbrella'), 'workspace.inviteMember', {
    workspaceId,
    id: crypto.randomUUID(),
    email,
    role: 'member',
  })
const inviteExternalGuestAs = async (workspaceId: string, userId: string, email: string) =>
  requestMutationWith(app, await tokenThrough(workspaceId, userId, workspaceId), 'workspace.inviteMember', {
    workspaceId,
    id: crypto.randomUUID(),
    email,
    role: 'external-guest',
    accessDays: null,
  })
const userIdOf = async (email: string) =>
  (await database.$client<{ id: string }[]>`select id from users where email = ${email}`)[0]?.id ?? ''
const signInGusWithAccount = () =>
  signInThrough(accountIdp, 'provider=oidc', { sub: 'gus-account', email: 'gus@gmail.com' })
const refusal = (message: string) =>
  expect.objectContaining({ error: 'app', message: expect.stringContaining(message) })

test('an Admin claims a domain by a DNS TXT record: the claim waits until Spyria finds the record, then holds and ends the sessions it no longer trusts', async () => {
  const benAccountToken = await tokenThrough('side', ben, null)
  const carlUmbrellaToken = await tokenThrough('umbrella', carl, 'umbrella')
  const claimed = await claimAs('umbrella', ana, '', ' @Umbrella.COM ')
  const record = claimed.body.claims?.[0]?.record ?? ''
  expect(record).toMatch(/^spyria-verify=[0-9a-f]{32}$/)
  expect(claimed).toEqual({
    status: 200,
    body: { claims: [{ domain: 'umbrella.com', record, isVerified: false }] },
  })
  expect((await claimAs('umbrella', ana, '/verify', 'umbrella.com')).body).toMatchObject({
    error: 'verification_record_not_found',
  })
  txtRecordsByDomain.set('umbrella.com', [['spyria-verify=someone-else'], ['v=spf1 -all']])
  expect((await claimAs('umbrella', ana, '/verify', 'umbrella.com')).body.error).toBe('verification_record_not_found')
  expect(await claimsOf('umbrella')).toEqual([{ domain: 'umbrella.com', isVerified: false }])
  txtRecordsByDomain.set('umbrella.com', [['v=spf1 -all'], [record.slice(0, 20), record.slice(20)]])
  expect(await claimAs('umbrella', ana, '/verify', 'umbrella.com')).toEqual({
    status: 200,
    body: { claims: [{ domain: 'umbrella.com', record, isVerified: true }] },
  })
  expect((await workspaceEventsOf(database, 'umbrella')).filter(({ type }) => type.startsWith('domain.'))).toEqual([
    { type: 'domain.claimed', actorId: ana, payload: { domain: 'umbrella.com' } },
  ])
  for (const ended of [benAccountToken, carlUmbrellaToken])
    expect((await requestAs(ended, '/api/workspace-creation')).status).toBe(401)
  expect(await sessionRowsOf(ben, carl)).toEqual([])
})

test('claiming is refused without Setup SSO, to a workspace without its own provider, for what is not a domain, and for a domain another workspace holds', async () => {
  await claimUmbrella()
  expect(await requestAs(await tokenThrough('tyrell', ben, 'tyrell'), '/api/domain-claims')).toMatchObject({
    status: 403,
    body: { error: 'missing_workspace_permission' },
  })
  expect(
    (await requestAs(await tokenThrough('side', ben, 'umbrella'), '/api/domain-claims', { domain: 'side.com' })).body,
  ).toMatchObject({ error: 'claim_needs_sso' })
  expect((await claimAs('tyrell', dee, '', 'localhost')).body).toMatchObject({ error: 'invalid_domain' })
  expect((await claimAs('tyrell', dee, '', 'umbrella.com')).body).toMatchObject({
    error: 'domain_claimed_elsewhere',
    message: 'umbrella.com belongs to another workspace of this Spyria: its addresses can join only that one',
  })
  expect(await claimsOf('tyrell')).toEqual([])
})

test('of two workspaces waiting for the same domain, only the first whose record is found gets it', async () => {
  await claimUmbrella()
  const tyrellRecord = (await claimAs('tyrell', dee, '', 'tyrell.com')).body.claims?.[0]?.record ?? ''
  const umbrellaRecord =
    (await claimAs('umbrella', ana, '', 'tyrell.com')).body.claims?.find(({ domain }) => domain === 'tyrell.com')
      ?.record ?? ''
  txtRecordsByDomain.set('tyrell.com', [[tyrellRecord], [umbrellaRecord]])
  expect((await claimAs('tyrell', dee, '/verify', 'tyrell.com')).status).toBe(200)
  expect((await claimAs('umbrella', ana, '/verify', 'tyrell.com')).body).toMatchObject({
    error: 'domain_claimed_elsewhere',
  })
  expect((await claimAs('umbrella', ana, '/release', 'tyrell.com')).status).toBe(200)
  expect((await claimAs('tyrell', dee, '/release', 'tyrell.com')).status).toBe(200)
  expect([...(await claimsOf('umbrella')), ...(await claimsOf('tyrell'))]).toEqual([
    { domain: 'umbrella.com', isVerified: true },
  ])
})

test('an address at a claimed domain is offered only the providers of its workspaces, the claiming one first, and its own account is refused', async () => {
  await claimUmbrella()
  expect(await providersOf('ben@umbrella.com')).toEqual([
    { id: 'workspace-0', kind: 'oidc', isWorkspaceSso: true },
    { id: 'workspace-1', kind: 'oidc', isWorkspaceSso: true },
  ])
  expect(await providersOf('new@umbrella.com')).toEqual([{ id: 'workspace-0', kind: 'oidc', isWorkspaceSso: true }])
  expect(await providersOf('carl@gmail.com')).toEqual([
    accountProvider,
    { id: 'workspace-0', kind: 'oidc', isWorkspaceSso: true },
  ])
  const throughAccount = await signInThrough(accountIdp, 'provider=oidc&email=ben@umbrella.com', {
    sub: 'ben-account',
    email: 'ben@umbrella.com',
  })
  expect(throughAccount.status).toBe(403)
  expect(throughAccount.page).toContain("ben@umbrella.com signs in through your organization's provider")
  expect(throughAccount.workspaceIds).toEqual([])
})

test('an address at a claimed domain that no workspace invited is told, through the claiming provider, that it needs an invite and cannot create a workspace', async () => {
  await claimUmbrella()
  const uninvited = await signInThrough(umbrellaIdp, 'provider=workspace-0&email=new@umbrella.com', {
    sub: 'new-umbrella',
    email: 'new@umbrella.com',
  })
  expect(uninvited.status).toBe(403)
  expect(uninvited.page).toContain(
    "umbrella.com belongs to your organization's workspace, which has not invited you: ask one of its Admins for an invite. Addresses at umbrella.com cannot create a workspace of their own.",
  )
  expect(uninvited.workspaceIds).toEqual([])
})

test("through the claiming workspace's provider, an address at its domain opens every workspace it belongs to, except one enforcing a provider of its own", async () => {
  await claimUmbrella()
  const throughUmbrella = await signInThrough(umbrellaIdp, 'provider=workspace-0&email=ben@umbrella.com', {
    sub: 'ben-umbrella',
    email: 'ben@umbrella.com',
  })
  expect(throughUmbrella.workspaceIds).toEqual(['side'])
  const throughTyrell = await signInThrough(tyrellIdp, 'provider=workspace-1&email=ben@umbrella.com', {
    sub: 'ben-tyrell',
    email: 'ben@umbrella.com',
  })
  expect(throughTyrell.workspaceIds).toEqual(['tyrell'])
  const sideToken = await tokenThrough('side', ben, 'umbrella')
  expect((await requestAs(sideToken, '/api/workspace-creation')).body).toEqual({ isOpen: false })
  expect(await openSessions(database, ben, 'tyrell', 'umbrella')).toHaveLength(0)
})

test('signing in to a workspace without its own SSO, from a browser signed in at a claimed domain, goes to the claiming provider', async () => {
  await claimUmbrella()
  const [session] = await openSessions(database, ben, 'side', 'umbrella')
  const started = await app.request('/auth/login?workspace=side', {
    headers: { cookie: `spyria_s_side=${session?.sessionId}` },
  })
  const location = new URL(started.headers.get('location') ?? '')
  expect(location.origin).toBe(umbrellaIdp.origin)
  expect(location.searchParams.get('login_hint')).toBe('ben@umbrella.com')
})

test("once its workspace claimed a domain, the workspace's provider refuses addresses elsewhere, members included", async () => {
  await claimUmbrella()
  const outside = await signInThrough(umbrellaIdp, 'workspace=umbrella', {
    sub: 'carl-umbrella',
    email: 'carl@gmail.com',
  })
  expect(outside.status).toBe(403)
  expect(outside.page).toContain(
    'This workspace signs in only addresses at its own domains, and carl@gmail.com is not one of them',
  )
  expect(outside.workspaceIds).toEqual([])
  expect(await openSessions(database, carl, 'umbrella', 'umbrella')).toHaveLength(0)
  const throughAccount = await signInThrough(accountIdp, 'provider=oidc', {
    sub: 'carl-account',
    email: 'carl@gmail.com',
  })
  expect(throughAccount.workspaceIds).toEqual(['side'])
  const carlToken = await tokenThrough('side', carl, null)
  expect((await requestAs(carlToken, '/api/workspace-creation')).body).toEqual({ isOpen: true })
})

test('creating a workspace is refused to an address at a claimed domain and to a session of a provider that claimed none', async () => {
  await claimUmbrella()
  const createdBy = async (workspaceId: string, providerWorkspaceId: string, id: string) =>
    requestMutationWith(app, await tokenThrough(workspaceId, ben, providerWorkspaceId), 'workspace.createWorkspace', {
      workspaceId,
      id,
      name: id,
    })
  expect(await createdBy('side', 'umbrella', 'ben-side-project')).toEqual(
    refusal("Your address belongs to your organization's workspace: it cannot create another one"),
  )
  expect(await createdBy('tyrell', 'tyrell', 'ben-tyrell-project')).toEqual(
    refusal("Your organization's sign-in opens only its workspace"),
  )
  expect(await database.$client`select 1 from workspaces where workspace_id like 'ben-%'`).toHaveLength(0)
})

test('invites refuse an address at a domain another workspace claimed, and in a claiming workspace an address outside its domains', async () => {
  await claimUmbrella()
  expect(await inviteAs('side', ben, 'new@umbrella.com')).toEqual(
    refusal('umbrella.com belongs to another workspace of this Spyria'),
  )
  expect(await inviteAs('umbrella', ana, 'pat@gmail.com')).toEqual(
    refusal('This workspace signs in only addresses at its own domains, and pat@gmail.com is not one of them'),
  )
  expect(await inviteAs('umbrella', ana, 'new@umbrella.com')).toEqual({})
  expect(await inviteAs('side', ben, 'pat@gmail.com')).toEqual({})
  expect([
    ...(await database.$client`select workspace_id, email from invitations where workspace_id in ('side', 'umbrella')
      order by workspace_id, email`),
  ]).toEqual([
    { workspace_id: 'side', email: 'pat@gmail.com' },
    { workspace_id: 'umbrella', email: 'new@umbrella.com' },
  ])
})

test("an Admin's change of claims is refused when their own address would end up outside the workspace's domains", async () => {
  await claimUmbrella()
  await addWorkspace('acme-sub', ana)
  await enforceSso('acme-sub', umbrellaIdp)
  expect((await claimAndVerify('acme-sub', ana, 'umbrella.fr')).body).toMatchObject({
    error: 'claim_would_lock_you_out',
    message:
      "Your own address is at umbrella.com, which would be outside this workspace's domains: you could no longer sign in",
  })
  expect((await claimAndVerify('umbrella', ana, 'umbrella.fr')).status).toBe(200)
  expect((await claimAs('umbrella', ana, '/release', 'umbrella.com')).body).toMatchObject({
    error: 'claim_would_lock_you_out',
  })
  expect((await claimAs('umbrella', ana, '/release', 'umbrella.fr')).status).toBe(200)
  expect(await claimsOf('umbrella')).toEqual([{ domain: 'umbrella.com', isVerified: true }])
  expect((await workspaceEventsOf(database, 'umbrella')).filter(({ type }) => type === 'domain.released')).toEqual([
    { type: 'domain.released', actorId: ana, payload: { domain: 'umbrella.fr' } },
  ])
})

test('releasing a claim frees the domain at once: the sessions its provider opened elsewhere end and own accounts sign in again', async () => {
  await claimUmbrella()
  await openBenSessionThroughTyrell()
  const sideToken = await tokenThrough('side', ben, 'umbrella')
  const released = await claimAs('umbrella', ana, '/release', 'umbrella.com')
  expect(released.body).toEqual({ claims: [] })
  expect((await requestAs(sideToken, '/api/workspace-creation')).status).toBe(401)
  expect((await workspaceEventsOf(database, 'umbrella')).filter(({ type }) => type === 'domain.released')).toEqual([
    { type: 'domain.released', actorId: ana, payload: { domain: 'umbrella.com' } },
  ])
  expect(await sessionRowsOf(ben)).not.toContainEqual(expect.objectContaining({ providerWorkspaceId: 'umbrella' }))
  const throughAccount = await signInThrough(accountIdp, 'provider=oidc', {
    sub: 'ben-account',
    email: 'ben@umbrella.com',
  })
  expect(throughAccount.workspaceIds).toEqual(['side'])
  expect((await claimAndVerify('umbrella', ana, 'umbrella.com')).status).toBe(200)
  expect((await requestAs(sideToken, '/api/workspace-creation')).status).toBe(401)
  expect(await sessionRowsOf(ben)).toEqual([{ workspaceId: 'tyrell', userId: ben, providerWorkspaceId: 'tyrell' }])
})

test('a new issuer for the claiming workspace ends the sessions its former provider opened in other workspaces', async () => {
  await claimUmbrella()
  await openBenSessionThroughTyrell()
  const sideToken = await tokenThrough('side', ben, 'umbrella')
  const encryptedClientSecret = await createSecretBox(secretsKeyring).seal('new-umbrella-secret')
  await confirmSsoSettings(
    database,
    {
      workspaceId: 'umbrella',
      userId: ana,
      email: 'ana@umbrella.com',
      provider: {
        preset: 'oidc',
        issuer: `${umbrellaIdp.issuer}/new`,
        clientId: 'spyria-umbrella',
        encryptedClientSecret,
        usesInstanceApp: false,
      },
    },
    {
      confirmedEmail: 'ana@umbrella.com',
      issuer: `${umbrellaIdp.issuer}/new`,
      subject: 'ana-new',
      canBindByEmail: true,
    },
  )
  expect((await requestAs(sideToken, '/api/workspace-creation')).status).toBe(401)
  expect(await sessionRowsOf(ben)).toEqual([{ workspaceId: 'tyrell', userId: ben, providerWorkspaceId: 'tyrell' }])
  expect(await claimsOf('umbrella')).toEqual([{ domain: 'umbrella.com', isVerified: true }])
})

test("stopping a workspace's SSO releases its claims and ends the sessions their providers opened, while deleting the workspace keeps its claims for a restore", async () => {
  await claimUmbrella()
  await openBenSessionThroughTyrell()
  const sideToken = await tokenThrough('side', ben, 'umbrella')
  const stopped = await requestAs(await tokenThrough('umbrella', ana, 'umbrella'), '/api/sso-settings/stop', {})
  expect(stopped.status).toBe(204)
  expect(await claimsOf('umbrella')).toEqual([])
  expect((await requestAs(sideToken, '/api/workspace-creation')).status).toBe(401)
  expect(await sessionRowsOf(ben)).toEqual([{ workspaceId: 'tyrell', userId: ben, providerWorkspaceId: 'tyrell' }])
  const events = await workspaceEventsOf(database, 'umbrella')
  expect(events.filter(({ payload }) => payload.domain === 'umbrella.com').map(({ type }) => type)).toEqual([
    'domain.claimed',
    'domain.released',
  ])
  expect(events.filter(({ type }) => type === 'sso.removed')).toEqual([
    { type: 'sso.removed', actorId: ana, payload: {} },
  ])
  expect((await claimAndVerify('tyrell', dee, 'tyrell.com')).status).toBe(200)
  expect(
    await requestMutationWith(app, await tokenThrough('tyrell', dee, 'tyrell'), 'workspace.deleteWorkspace', {
      workspaceId: 'tyrell',
      confirmation: 'DELETE',
    }),
  ).toEqual({})
  expect(await claimsOf('tyrell')).toEqual([{ domain: 'tyrell.com', isVerified: true }])
})

test('claiming and checking domains answer 429 past their budget per address', async () => {
  const limitedApp = createApp({
    database,
    ...testAuthSettings,
    authMode: 'sso',
    secretsKeyring,
    rateLimits: rateBudgets,
    resolveTxt: async () => [],
  })
  await addWorkspace('acme-sub', ana)
  await enforceSso('acme-sub', umbrellaIdp)
  await claimAndVerify('acme-sub', ana, 'umbrella.fr')
  const token = await tokenThrough('acme-sub', ana, 'acme-sub')
  const check = () =>
    limitedApp.request('/api/domain-claims/verify', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ domain: 'umbrella.fr' }),
    })
  for (let sent = 0; sent < rateBudgets.domainClaims.count; sent++) expect((await check()).status).toBe(400)
  expect((await check()).status).toBe(429)
})

test('a workspace enforcing SSO admits an external guest through their own account once it claims a domain, for 12 hours, and never through its provider', async () => {
  expect(await inviteExternalGuestAs('umbrella', ana, 'gus@gmail.com')).toEqual(
    refusal('admits external guests once it has claimed its domain'),
  )
  expect((await claimUmbrella()).status).toBe(200)
  expect(await inviteExternalGuestAs('umbrella', ana, 'gus@gmail.com')).toEqual({})
  expect(await providersOf('gus@gmail.com')).toEqual([accountProvider])

  expect((await signInGusWithAccount()).workspaceIds).toEqual(['umbrella'])
  const gus = await userIdOf('gus@gmail.com')
  const [session] = await database.$client<{ providerWorkspaceId: string | null; lifetime: string }[]>`
    select provider_workspace_id as "providerWorkspaceId", (expires_at - signed_in_at)::text as lifetime
    from sessions where user_id = ${gus}`
  expect(session).toEqual({ providerWorkspaceId: null, lifetime: '12:00:00' })

  const throughProvider = await signInThrough(umbrellaIdp, 'workspace=umbrella', {
    sub: 'gus-umbrella',
    email: 'gus@gmail.com',
  })
  expect(throughProvider.workspaceIds).toEqual([])
  expect(await openSessions(database, carl, 'umbrella', null)).toHaveLength(0)
})

test("a Spyria without account sign-in refuses to invite an external guest into a workspace enforcing SSO, and a guest invited before is told why the workspace's own sign-in does not open it", async () => {
  const withoutAccountSignIn = createApp({
    database,
    ...testAuthSettings,
    authMode: 'sso',
    secretsKeyring,
    resolveTxt: async (domain) => txtRecordsByDomain.get(domain) ?? [],
  })
  expect((await claimUmbrella()).status).toBe(200)
  expect(
    await requestMutationWith(
      withoutAccountSignIn,
      await tokenThrough('umbrella', ana, 'umbrella'),
      'workspace.inviteMember',
      {
        workspaceId: 'umbrella',
        id: crypto.randomUUID(),
        email: 'gus@gmail.com',
        role: 'external-guest',
        accessDays: null,
      },
    ),
  ).toEqual(refusal('External guests sign in with Google or Microsoft, which this Spyria does not offer'))

  expect(await inviteExternalGuestAs('umbrella', ana, 'gus@gmail.com')).toEqual({})
  expect(await (await withoutAccountSignIn.request('/auth/providers?email=gus%40gmail.com')).json()).toEqual({
    providers: [],
    hasAccountSignIn: false,
    emailCode: false,
  })
  expect((await (await app.request('/auth/providers?email=gus%40gmail.com')).json()).hasAccountSignIn).toBe(true)
  const { callbackAfter: callbackWithout } = fakeIdpSignInOf({ database, secretsKeyring, app: withoutAccountSignIn })
  const started = await withoutAccountSignIn.request('/auth/login?workspace=umbrella')
  const { page } = await callbackWithout(umbrellaIdp, started, { sub: 'gus-umbrella', email: 'gus@gmail.com' })
  expect(page).toContain('guests sign in with Google or Microsoft, which this Spyria does not offer yet')
  expect(page).not.toContain('No workspace has invited')

  const throughProvider = await signInThrough(umbrellaIdp, 'workspace=umbrella', {
    sub: 'gus-umbrella',
    email: 'gus@gmail.com',
  })
  expect(throughProvider.page).toContain('choose one of them rather than the workspace&#39;s own sign-in')
})

test("with email sending, the sign-in screen offers a code to every address outside a claimed domain once a workspace enforcing SSO has verified its domain, and an invited guest refused by the workspace's sign-in is told to ask for one", async () => {
  const sendingEmail = createApp({
    database,
    ...testAuthSettings,
    authMode: 'sso',
    secretsKeyring,
    mailer: { send: async () => {} },
    resolveTxt: async (domain) => txtRecordsByDomain.get(domain) ?? [],
  })
  const emailCodeOf = async (server: typeof app, email: string) =>
    (await (await server.request(`/auth/providers?email=${encodeURIComponent(email)}`)).json()).emailCode
  expect(await emailCodeOf(sendingEmail, 'gus@gmail.com')).toBe(false)

  expect((await claimUmbrella()).status).toBe(200)
  expect(await inviteExternalGuestAs('umbrella', ana, 'gus@gmail.com')).toEqual({})
  const offeredByAddress = await Promise.all(
    ['gus@gmail.com', 'stranger@gmail.com', 'ben@umbrella.com'].map((email) => emailCodeOf(sendingEmail, email)),
  )
  expect(offeredByAddress).toEqual([true, true, false])
  expect(await emailCodeOf(app, 'gus@gmail.com')).toBe(false)

  const { callbackAfter } = fakeIdpSignInOf({ database, secretsKeyring, app: sendingEmail })
  const started = await sendingEmail.request('/auth/login?workspace=umbrella')
  const { page } = await callbackAfter(umbrellaIdp, started, { sub: 'gus-umbrella', email: 'gus@gmail.com' })
  expect(page).toContain('ask for a code by email on the sign-in screen')
  expect(page).not.toContain('tell the person who invited you')
})

test("an address at the workspace's own claimed domain is never an external guest, and a guest's sessions end with the workspace's last claim or their access", async () => {
  expect((await claimUmbrella()).status).toBe(200)
  expect(await inviteExternalGuestAs('umbrella', ana, 'ben@umbrella.com')).toEqual(
    refusal("Addresses at umbrella.com belong to this workspace's organization: invite them as members"),
  )
  expect((await claimAndVerify('tyrell', dee, 'tyrell.com')).status).toBe(200)
  expect(await inviteExternalGuestAs('umbrella', ana, 'dee@tyrell.com')).toEqual(
    refusal('tyrell.com belongs to another workspace'),
  )

  expect(await inviteExternalGuestAs('umbrella', ana, 'gus@gmail.com')).toEqual({})
  expect((await signInGusWithAccount()).workspaceIds).toEqual(['umbrella'])
  const gus = await userIdOf('gus@gmail.com')
  const guestToken = await tokenThrough('umbrella', gus, null)
  await database.$client`
    update memberships set access_expires_at = now() - interval '1 second' where workspace_id = 'umbrella' and user_id = ${gus}`
  expect((await requestAs(guestToken, '/api/workspace-creation')).status).toBe(401)
  expect(await openSessions(database, gus, 'umbrella', null)).toHaveLength(0)

  await database.$client`update memberships set access_expires_at = null where workspace_id = 'umbrella' and user_id = ${gus}`
  await tokenThrough('umbrella', gus, null)
  expect((await claimAs('umbrella', ana, '/release', 'umbrella.com')).status).toBe(200)
  expect(await sessionRowsOf(gus)).toEqual([])
  expect((await signInGusWithAccount()).workspaceIds).toEqual([])
})
