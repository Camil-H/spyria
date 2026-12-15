import { afterAll, beforeEach, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { resetDatabase } from '@spyria/db/postgres'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'
import { createApp } from '../app.ts'
import { startFakeIdp } from '../testing/fake-idp.ts'
import { fakeIdpSignInOf } from '../testing/sign-in.ts'
import { testAuthSettings } from '../testing/testing.ts'
import { secretsKeyringOf } from './secret-box.ts'

const testDatabase = await createTestDatabase()
const { database } = testDatabase
const secretsKeyring = secretsKeyringOf('workspace-links-integration-secrets-key')
const accountIdp = await startFakeIdp()
const umbrellaIdp = await startFakeIdp()
const starkIdp = await startFakeIdp()
accountIdp.clientSecrets['spyria-accounts'] = 'accounts-secret'
umbrellaIdp.clientSecrets['spyria-umbrella'] = 'umbrella-secret'
const app = createApp({
  database,
  ...testAuthSettings,
  authMode: 'sso',
  secretsKeyring,
  installHostToken: 'install-host-token',
  instanceSignInApps: {
    oidc: { issuer: accountIdp.issuer, clientId: 'spyria-accounts', clientSecret: 'accounts-secret' },
  },
})
afterAll(async () => {
  for (const idp of [accountIdp, umbrellaIdp, starkIdp]) await idp.server.stop(true)
  await testDatabase.drop()
}, databaseDropTimeoutMilliseconds)

const { addWorkspace, enforceSso, callbackAfter } = fakeIdpSignInOf({ database, secretsKeyring, app })
const weekSeconds = 7 * 24 * 60 * 60
const signedLinkOf = ({
  id = crypto.randomUUID(),
  expiresAtSeconds = Math.floor(Date.now() / 1000) + weekSeconds,
  tokenSecret = testAuthSettings.tokenSecret,
} = {}) => {
  const key = createHash('sha512').update(`${tokenSecret}:workspace-link`).digest('hex')
  const signature = createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')
  return `${id}.${expiresAtSeconds}.${signature}`
}
const canCreateWith = async (link: string) =>
  (await (await app.request(`/auth/mode?${new URLSearchParams({ setup: link })}`)).json()).canCreateWorkspace
const startCreation = (link: string, form: Record<string, string>) =>
  app.request('/auth/first-workspace', {
    method: 'POST',
    headers: { origin: testAuthSettings.appOrigin },
    body: new URLSearchParams({ setupToken: link, ...form }),
  })
const withAccount = { name: ' Olive lab ', accountProvider: 'oidc' }
const withUmbrellaProvider = {
  name: 'Umbrella',
  preset: 'oidc',
  issuer: umbrellaIdp.issuer,
  clientId: 'spyria-umbrella',
  clientSecret: 'umbrella-secret',
}
const workspaceNames = async () =>
  (await database.$client<{ name: string }[]>`select name from workspaces order by name`).map(({ name }) => name)
const revoke = (link: unknown) =>
  app.request('/auth/workspace-links/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ link }),
  })
const linkNotValid =
  'This link is not valid, has expired or was already used: ask the person who runs this Spyria for a new one'

beforeEach(async () => {
  await resetDatabase(database)
  await addWorkspace('stark')
})

test("on a Spyria that has workspaces, an operator's link lets one person create one workspace as its Admin, without pairing this machine's runtime host to it", async () => {
  const link = signedLinkOf()
  expect(await (await app.request(`/auth/mode?setup=${link}`)).json()).toMatchObject({
    isBeingSetUp: false,
    canCreateWorkspace: true,
  })
  const created = await callbackAfter(accountIdp, await startCreation(link, withAccount), {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  expect(created.page).toContain('"status":"signed_in"')
  const [workspace] = await database.$client<{ workspaceId: string; role: string; email: string }[]>`
    select workspace_id as "workspaceId", role, users.email from workspaces join memberships using (workspace_id)
    join users on users.id = memberships.user_id where workspaces.name = 'Olive lab'`
  expect(workspace).toMatchObject({ role: 'admin', email: 'olive@gmail.com' })
  expect(created).toMatchObject({ sessions: [{ workspaceId: workspace?.workspaceId }] })
  expect(
    await database.$client`select 1 from runtime_hosts where workspace_id = ${workspace?.workspaceId ?? ''}`,
  ).toHaveLength(0)
  expect(await canCreateWith(link)).toBe(false)
  const reused = await startCreation(link, withAccount)
  expect(reused.status).toBe(400)
  expect(await reused.text()).toContain(linkNotValid)
  expect(await workspaceNames()).toEqual(['Acme', 'Globex', 'Olive lab', 'stark'])
})

test('two people completing sign-in from the same link at once create one workspace', async () => {
  const link = signedLinkOf()
  const [oliveStart, peteStart] = [await startCreation(link, withAccount), await startCreation(link, withAccount)]
  const results = await Promise.all([
    callbackAfter(accountIdp, oliveStart, { sub: 'olive-account', email: 'olive@gmail.com' }),
    callbackAfter(accountIdp, peteStart, { sub: 'pete-account', email: 'pete@gmail.com' }),
  ])
  expect(results.map(({ status }) => status).sort()).toEqual([200, 403])
  expect(results.find(({ status }) => status === 403)?.page).toContain(linkNotValid)
  expect(await workspaceNames()).toEqual(['Acme', 'Globex', 'Olive lab', 'stark'])
})

test('an expired or altered link, a link signed with another secret and the setup token offer no creation and create nothing', async () => {
  const link = signedLinkOf()
  const refusedLinks = [
    signedLinkOf({ expiresAtSeconds: Math.floor(Date.now() / 1000) - 1 }),
    signedLinkOf({ tokenSecret: 'another-secret' }),
    `${link}x`,
    link.replace(/\.\d+\./, `.${Math.floor(Date.now() / 1000) + 2 * weekSeconds}.`),
    '',
  ]
  for (const refused of refusedLinks) {
    expect(await canCreateWith(refused)).toBe(false)
    const started = await startCreation(refused, withAccount)
    expect(started.status).toBe(403)
    expect(started.headers.get('location')).toBeNull()
    expect(await started.text()).toContain(linkNotValid)
  }
  expect(await canCreateWith(testAuthSettings.setupToken)).toBe(false)
  expect(await (await startCreation(testAuthSettings.setupToken, withAccount)).text()).toContain(
    'This Spyria already has a workspace: ask the person who runs it for a link that creates yours',
  )
  expect(await workspaceNames()).toEqual(['Acme', 'Globex', 'stark'])
})

test('an operator revokes an unused link, which then creates nothing; revoking it again or once used says so, and an altered link is refused', async () => {
  const revoked = signedLinkOf()
  const started = await startCreation(revoked, withAccount)
  expect(await (await revoke(revoked)).json()).toEqual({ status: 'revoked' })
  expect(await (await revoke(revoked)).json()).toEqual({ status: 'already_revoked' })
  expect(await canCreateWith(revoked)).toBe(false)
  const completed = await callbackAfter(accountIdp, started, { sub: 'olive-account', email: 'olive@gmail.com' })
  expect(completed.status).toBe(403)
  expect(completed.page).toContain(linkNotValid)

  const used = signedLinkOf()
  await callbackAfter(accountIdp, await startCreation(used, withAccount), {
    sub: 'pete-account',
    email: 'pete@gmail.com',
  })
  expect(await (await revoke(used)).json()).toEqual({ status: 'already_used' })
  for (const altered of [`${revoked}x`, signedLinkOf({ tokenSecret: 'another-secret' }), undefined]) {
    const refused = await revoke(altered)
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'workspace_link_not_valid' })
  }
  expect(await workspaceNames()).toEqual(['Acme', 'Globex', 'Olive lab', 'stark'])
})

test('an address at a domain another workspace claimed cannot create a workspace from a link, through its own provider, and the link stays unused', async () => {
  await enforceSso('stark', starkIdp)
  await database.$client`
    insert into domain_claims (workspace_id, domain, token, created_at, verified_at)
    values ('stark', 'umbrella.com', 'claim-token', now(), now())`
  const link = signedLinkOf()
  const refused = await callbackAfter(umbrellaIdp, await startCreation(link, withUmbrellaProvider), {
    sub: 'carol-subject',
    email: 'carol@umbrella.com',
  })
  expect(refused.status).toBe(403)
  expect(refused.page).toContain('umbrella.com belongs to another workspace of this Spyria')
  expect(await workspaceNames()).toEqual(['Acme', 'Globex', 'stark'])
  expect(await canCreateWith(link)).toBe(true)
})

test("on a Spyria without any workspace, a link creates nothing: only the setup link creates the first workspace, paired with this machine's runtime host", async () => {
  const startedWhileStarkExisted = await startCreation(signedLinkOf(), withAccount)
  await database.$client`truncate workspaces, users cascade`
  const link = signedLinkOf()
  expect(await (await app.request(`/auth/mode?setup=${link}`)).json()).toMatchObject({
    isBeingSetUp: true,
    canCreateWorkspace: false,
  })
  const refused = await startCreation(link, withAccount)
  expect(refused.status).toBe(400)
  expect(refused.headers.get('location')).toBeNull()
  expect(await refused.text()).toContain(
    'This Spyria is being set up: open the setup link to create its first workspace',
  )
  const completed = await callbackAfter(accountIdp, startedWhileStarkExisted, {
    sub: 'olive-account',
    email: 'olive@gmail.com',
  })
  expect(completed.status).toBe(403)
  expect(completed.page).toContain('This Spyria is being set up: open the setup link to create its first workspace')
  expect(await workspaceNames()).toEqual([])
  expect(await database.$client`select 1 from workspace_links`).toHaveLength(0)
})
