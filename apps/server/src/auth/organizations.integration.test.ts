import { afterAll, beforeEach, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { resetDatabase, transactWithin } from '@spyria/db/postgres'
import { purgeWorkspaceRows } from '@spyria/db/server-writes'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'
import { createApp } from '../app.ts'
import { operatorSignatureOf } from '../operator/operator-requests.ts'
import { startFakeIdp } from '../testing/fake-idp.ts'
import { fakeIdpSignInOf } from '../testing/sign-in.ts'
import { rejectionOf, testAuthSettings } from '../testing/testing.ts'
import { secretsKeyringOf } from './secret-box.ts'
import { assertOrganizationsServed } from './sso.ts'
import { workspaceLinkKeyOf } from './workspace-links.ts'

const testDatabase = await createTestDatabase()
const { database } = testDatabase
const secretsKeyring = secretsKeyringOf('organizations-integration-secrets-key')
const accountIdp = await startFakeIdp()
const umbrellaIdp = await startFakeIdp()
accountIdp.clientSecrets['spyria-accounts'] = 'accounts-secret'
umbrellaIdp.clientSecrets['spyria-umbrella'] = 'umbrella-secret'
const appServing = (organizations: 'one' | 'several', billing: 'off' | 'stripe' = 'off', installHostToken?: string) =>
  createApp({
    database,
    ...testAuthSettings,
    authMode: 'sso',
    secretsKeyring,
    organizations,
    billing,
    installHostToken,
    instanceSignInApps: {
      oidc: { issuer: accountIdp.issuer, clientId: 'spyria-accounts', clientSecret: 'accounts-secret' },
    },
  })
const oneOrganization = appServing('one')
const severalOrganizations = appServing('several')
const billedOrganizations = appServing('several', 'stripe', 'ABCDEFGHJKMNPQRS')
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

const freeWorkspaceAlreadyCreated =
  'This address already created a workspace on the free plan. Once that workspace is on Team, or has been erased, this address can create another.'
const freeCreationBy = async (sub: string, email: string, name: string) =>
  callbackAfter(
    accountIdp,
    await startCreation(billedOrganizations, '', { name, accountProvider: 'oidc' }),
    { sub, email },
    billedOrganizations,
  )
const workspaceIdNamed = async (name: string) =>
  (
    await database.$client<{ workspaceId: string }[]>`
    select workspace_id as "workspaceId" from workspaces where name = ${name}`
  )[0]?.workspaceId ?? ''
const setPlanAsOperator = async (name: string, plan: string) => {
  const path = `/operator/workspaces/${await workspaceIdNamed(name)}/plan`
  const body = JSON.stringify({ name, plan: { plan } })
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = crypto.randomUUID()
  const signature = operatorSignatureOf(
    workspaceLinkKeyOf(testAuthSettings.tokenSecret),
    { method: 'POST', pathAndQuery: path, body },
    { timestamp, nonce },
  )
  return billedOrganizations.request(path, {
    method: 'POST',
    headers: {
      authorization: `Spyria-Operator ${timestamp}.${nonce}.${signature}`,
      'content-type': 'application/json',
    },
    body,
  })
}
const eraseWorkspaceNamed = async (name: string) => {
  const workspaceId = await workspaceIdNamed(name)
  await database.$client.begin((sql) => transactWithin(sql)((tx) => purgeWorkspaceRows(tx, workspaceId)))
}

test('with billing on, anyone with an account of the instance creates a free workspace without a link; a second is refused while the first is on Starter, and allowed again once it is on Team or erased, links not counted', async () => {
  await callbackAfter(accountIdp, await startCreation(oneOrganization, testAuthSettings.setupToken, withAccount), {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  expect(await modeWith(billedOrganizations)).toMatchObject({ canCreateWorkspace: false, canCreateFreeWorkspace: true })
  expect(await modeWith(severalOrganizations)).toMatchObject({ canCreateFreeWorkspace: false })

  const first = await freeCreationBy('dana-account', 'dana@gmail.com', 'Dana lab')
  expect(first.page).toContain('"status":"signed_in"')
  const refused = await freeCreationBy('dana-account', 'dana@gmail.com', 'Dana two')
  expect(refused.status).toBe(403)
  expect(refused.page).toContain(freeWorkspaceAlreadyCreated)
  expect((await freeCreationBy('erin-account', 'erin@gmail.com', 'Erin lab')).page).toContain('"status":"signed_in"')

  await callbackAfter(
    accountIdp,
    await startCreation(billedOrganizations, signedLinkOf(), { name: 'Dana linked', accountProvider: 'oidc' }),
    { sub: 'dana-account', email: 'dana@gmail.com' },
    billedOrganizations,
  )
  expect((await setPlanAsOperator('Dana lab', 'team')).status).toBe(200)
  expect((await freeCreationBy('dana-account', 'dana@gmail.com', 'Dana two')).page).toContain('"status":"signed_in"')

  await database.$client`
    update workspaces set deleted_at = now(), purge_at = now() + interval '7 days' where name = 'Dana two'`
  expect((await freeCreationBy('dana-account', 'dana@gmail.com', 'Dana three')).page).toContain(
    freeWorkspaceAlreadyCreated,
  )
  await eraseWorkspaceNamed('Dana two')
  expect((await freeCreationBy('dana-account', 'dana@gmail.com', 'Dana three')).page).toContain('"status":"signed_in"')

  expect([
    ...(await database.$client<{ name: string; plan: string | null; creator: string | null }[]>`
      select workspaces.name, workspace_plans.plan, users.email as creator
      from workspaces left join workspace_plans using (workspace_id)
      left join users on users.id = workspace_plans.self_serve_creator_id order by workspaces.name`),
  ]).toEqual([
    { name: 'Dana lab', plan: 'team', creator: 'dana@gmail.com' },
    { name: 'Dana linked', plan: 'starter', creator: null },
    { name: 'Dana three', plan: 'starter', creator: 'dana@gmail.com' },
    { name: 'Erin lab', plan: 'starter', creator: 'erin@gmail.com' },
    { name: 'Olive lab', plan: null, creator: null },
  ])
})

test("a free workspace needs an account of the instance and billing on; it is never the instance's first, and never pairs its runtime host", async () => {
  expect(await (await startCreation(billedOrganizations, '', withAccount)).text()).toContain(
    'This Spyria is being set up: open the setup link to create its first workspace',
  )
  expect(await modeWith(billedOrganizations)).toMatchObject({ canCreateFreeWorkspace: false })
  await callbackAfter(
    accountIdp,
    await startCreation(billedOrganizations, testAuthSettings.setupToken, withAccount),
    { sub: 'olive-account', email: 'olive@gmail.com' },
    billedOrganizations,
  )
  expect((await freeCreationBy('dana-account', 'dana@gmail.com', 'Dana lab')).page).toContain('"status":"signed_in"')
  expect([
    ...(await database.$client<{ name: string; hosts: number }[]>`
      select workspaces.name, count(runtime_hosts.id)::int as hosts
      from workspaces left join runtime_hosts using (workspace_id) group by workspaces.name order by workspaces.name`),
  ]).toEqual([
    { name: 'Dana lab', hosts: 0 },
    { name: 'Olive lab', hosts: 1 },
  ])
  expect(await (await startCreation(billedOrganizations, '', withUmbrellaProvider)).text()).toContain(
    "A free workspace is created with an account of this Spyria. Once it exists, an Admin can make your organization's provider its way in, in Workspace settings.",
  )
  const withoutBilling = await startCreation(severalOrganizations, '', withAccount)
  expect(withoutBilling.headers.get('location')).toBeNull()
  expect(await withoutBilling.text()).toContain(
    'This link is not valid, has expired or was already used: ask the person who runs this Spyria for a new one',
  )
  expect(await workspaceNames()).toEqual(['Dana lab', 'Olive lab'])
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
