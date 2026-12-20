import { afterAll, beforeEach, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { resetDatabase } from '@spyria/db/postgres'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'
import { createApp } from '../app.ts'
import { startFakeIdp } from '../testing/fake-idp.ts'
import { fakeIdpSignInOf } from '../testing/sign-in.ts'
import { rejectionOf, testAuthSettings } from '../testing/testing.ts'
import { secretsKeyringOf } from './secret-box.ts'
import { assertOrganizationsServed } from './sso.ts'

const testDatabase = await createTestDatabase()
const { database } = testDatabase
const secretsKeyring = secretsKeyringOf('organizations-integration-secrets-key')
const accountIdp = await startFakeIdp()
const umbrellaIdp = await startFakeIdp()
accountIdp.clientSecrets['spyria-accounts'] = 'accounts-secret'
umbrellaIdp.clientSecrets['spyria-umbrella'] = 'umbrella-secret'
const appServing = (organizations: 'one' | 'several', billing: 'off' | 'stripe' = 'off') =>
  createApp({
    database,
    ...testAuthSettings,
    authMode: 'sso',
    secretsKeyring,
    organizations,
    billing,
    instanceSignInApps: {
      oidc: { issuer: accountIdp.issuer, clientId: 'spyria-accounts', clientSecret: 'accounts-secret' },
    },
  })
const oneOrganization = appServing('one')
const severalOrganizations = appServing('several')
const billedOrganizations = appServing('several', 'stripe')
afterAll(async () => {
  for (const idp of [accountIdp, umbrellaIdp]) await idp.server.stop(true)
  await testDatabase.drop()
}, databaseDropTimeoutMilliseconds)

const { callbackAfter } = fakeIdpSignInOf({ database, secretsKeyring, app: oneOrganization })
const signedLinkOf = (id = crypto.randomUUID()) => {
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
  const key = createHash('sha512').update(`${testAuthSettings.tokenSecret}:workspace-link`).digest('hex')
  const signature = createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')
  return `${id}.${expiresAtSeconds}.${signature}`
}
type Served = typeof oneOrganization
const modeWith = async (app: Served, setup?: string) =>
  (await app.request(setup === undefined ? '/auth/mode' : `/auth/mode?${new URLSearchParams({ setup })}`)).json()
const startCreation = (app: Served, setupToken: string, form: Record<string, string>) =>
  app.request('/auth/first-workspace', {
    method: 'POST',
    headers: { origin: testAuthSettings.appOrigin },
    body: new URLSearchParams({ setupToken, ...form }),
  })
const withAccount = { name: 'Olive lab', accountProvider: 'oidc' }
const withUmbrellaProvider = {
  name: 'Umbrella',
  preset: 'oidc',
  issuer: umbrellaIdp.issuer,
  clientId: 'spyria-umbrella',
  clientSecret: 'umbrella-secret',
}
const workspaceNames = async () =>
  (await database.$client<{ name: string }[]>`select name from workspaces order by name`).map(({ name }) => name)
const oneOrganizationOnly =
  'This Spyria serves one organization, which has its workspace already: ask one of its Admins to invite you'

beforeEach(async () => {
  await resetDatabase(database)
  await database.$client`truncate workspaces, users cascade`
})

test("serving one organization, the setup link creates its workspace with the organization's provider, which then enforces SSO", async () => {
  expect(await modeWith(oneOrganization, testAuthSettings.setupToken)).toMatchObject({
    isBeingSetUp: true,
    organizations: 'one',
    canCreateWorkspace: true,
  })
  const created = await callbackAfter(
    umbrellaIdp,
    await startCreation(oneOrganization, testAuthSettings.setupToken, withUmbrellaProvider),
    { sub: 'carol-subject', email: 'carol@umbrella.com' },
  )
  expect(created.page).toContain('"status":"signed_in"')
  expect(await workspaceNames()).toEqual(['Umbrella'])
  const enforced = await database.$client<{ issuer: string }[]>`select issuer from workspace_sso`
  expect(enforced.map(({ issuer }) => issuer)).toEqual([umbrellaIdp.issuer])
})

test('serving one organization, neither a workspace link nor the setup link creates a second workspace, and both say why', async () => {
  await callbackAfter(accountIdp, await startCreation(oneOrganization, testAuthSettings.setupToken, withAccount), {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  const link = signedLinkOf()
  for (const setup of [link, testAuthSettings.setupToken, `${link}x`]) {
    expect(await modeWith(oneOrganization, setup)).toMatchObject({
      isBeingSetUp: false,
      organizations: 'one',
      canCreateWorkspace: false,
      setupNotice: oneOrganizationOnly,
    })
    const refused = await startCreation(oneOrganization, setup, withAccount)
    expect(refused.headers.get('location')).toBeNull()
    expect(await refused.text()).toContain(oneOrganizationOnly)
  }
  expect(await modeWith(oneOrganization)).not.toHaveProperty('setupNotice')
  expect(await workspaceNames()).toEqual(['Olive lab'])
  expect(await database.$client`select 1 from workspace_links`).toHaveLength(0)
})

test('a creation started from a link before the instance served one organization creates nothing once it does, and leaves the link unused', async () => {
  await callbackAfter(accountIdp, await startCreation(oneOrganization, testAuthSettings.setupToken, withAccount), {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  const startedWhileServingSeveral = await startCreation(severalOrganizations, signedLinkOf(), withUmbrellaProvider)
  expect(startedWhileServingSeveral.status).toBe(302)
  const completed = await callbackAfter(umbrellaIdp, startedWhileServingSeveral, {
    sub: 'carol-subject',
    email: 'carol@umbrella.com',
  })
  expect(completed.status).toBe(403)
  expect(completed.page).toContain(oneOrganizationOnly)
  expect(await workspaceNames()).toEqual(['Olive lab'])
  expect(await database.$client`select 1 from workspace_links`).toHaveLength(0)
})

test('serving several organizations, a workspace link creates another workspace, and the setup link says to ask for one', async () => {
  await callbackAfter(accountIdp, await startCreation(oneOrganization, testAuthSettings.setupToken, withAccount), {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  const link = signedLinkOf()
  expect(await modeWith(severalOrganizations, link)).toMatchObject({
    organizations: 'several',
    canCreateWorkspace: true,
  })
  expect(await modeWith(severalOrganizations, link)).not.toHaveProperty('setupNotice')
  await callbackAfter(
    umbrellaIdp,
    await startCreation(severalOrganizations, link, withUmbrellaProvider),
    {
      sub: 'carol-subject',
      email: 'carol@umbrella.com',
    },
    severalOrganizations,
  )
  expect(await (await startCreation(severalOrganizations, testAuthSettings.setupToken, withAccount)).text()).toContain(
    'This Spyria already has a workspace: ask the person who runs it for a link that creates yours',
  )
  expect(await workspaceNames()).toEqual(['Olive lab', 'Umbrella'])
})

test('with billing on, a workspace starts on Starter; one created with billing off has no plan and stays grandfathered', async () => {
  await callbackAfter(accountIdp, await startCreation(severalOrganizations, testAuthSettings.setupToken, withAccount), {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  await callbackAfter(
    umbrellaIdp,
    await startCreation(billedOrganizations, signedLinkOf(), withUmbrellaProvider),
    { sub: 'carol-subject', email: 'carol@umbrella.com' },
    billedOrganizations,
  )
  expect([
    ...(await database.$client<{ name: string; plan: string | null; includedRuntimeHours: unknown }[]>`
      select workspaces.name, workspace_plans.plan, workspace_plans.included_runtime_hours as "includedRuntimeHours"
      from workspaces left join workspace_plans using (workspace_id) order by workspaces.name`),
  ]).toEqual([
    { name: 'Olive lab', plan: null, includedRuntimeHours: null },
    { name: 'Umbrella', plan: 'starter', includedRuntimeHours: null },
  ])
})

test('the server starts serving one organization on an instance with at most one workspace, and refuses once it holds two, deleted ones included; several always starts', async () => {
  await assertOrganizationsServed(database, 'one')
  await callbackAfter(accountIdp, await startCreation(oneOrganization, testAuthSettings.setupToken, withAccount), {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  await assertOrganizationsServed(database, 'one')
  await callbackAfter(
    umbrellaIdp,
    await startCreation(severalOrganizations, signedLinkOf(), withUmbrellaProvider),
    {
      sub: 'carol-subject',
      email: 'carol@umbrella.com',
    },
    severalOrganizations,
  )
  await database.$client`update workspaces set deleted_at = now() where name = 'Umbrella'`
  const refusal = await rejectionOf(assertOrganizationsServed(database, 'one'))
  expect(refusal.message).toBe(
    'This Spyria holds 2 workspaces, so it serves several organizations: set SPYRIA_ORGANIZATIONS=several, or organizations = "several" with OpenTofu',
  )
  await assertOrganizationsServed(database, 'several')
})
