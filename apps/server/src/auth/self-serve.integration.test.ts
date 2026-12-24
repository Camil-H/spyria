import { afterAll, beforeEach, expect, test } from 'bun:test'
import { createHash, createHmac } from 'node:crypto'
import { resetDatabase } from '@spyria/db/postgres'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'
import { createApp } from '../app.ts'
import { operatorSignatureOf } from '../operator/operator-requests.ts'
import { createRateLimiter, type RateBudgets } from '../rate-limits.ts'
import { startFakeIdp } from '../testing/fake-idp.ts'
import { fakeIdpSignInOf } from '../testing/sign-in.ts'
import { captureLogs, testAuthSettings } from '../testing/testing.ts'
import { secretsKeyringOf } from './secret-box.ts'
import { workspaceLinkKeyOf } from './workspace-links.ts'

const testDatabase = await createTestDatabase()
const { database } = testDatabase
const secretsKeyring = secretsKeyringOf('self-serve-integration-secrets-key')
const accountIdp = await startFakeIdp()
accountIdp.clientSecrets['spyria-accounts'] = 'accounts-secret'
const legalLinks = { termsUrl: 'https://example.com/terms', privacyUrl: 'https://example.com/privacy' }
const billedAppWith = (settings: { legalLinks?: typeof legalLinks; rateLimits?: Partial<RateBudgets> } = {}) =>
  createApp({
    database,
    ...testAuthSettings,
    authMode: 'sso',
    secretsKeyring,
    organizations: 'several',
    billing: 'stripe',
    legalLinks: settings.legalLinks,
    rateLimiter: createRateLimiter({ ...testAuthSettings.rateLimits, ...settings.rateLimits }),
    trustedProxy: 'cloudflare',
    instanceSignInApps: {
      oidc: { issuer: accountIdp.issuer, clientId: 'spyria-accounts', clientSecret: 'accounts-secret' },
    },
  })
type Served = ReturnType<typeof billedAppWith>
const withTerms = billedAppWith({ legalLinks })
const withoutTerms = billedAppWith()
afterAll(async () => {
  await accountIdp.server.stop(true)
  await testDatabase.drop()
}, databaseDropTimeoutMilliseconds)

const { callbackAfter } = fakeIdpSignInOf({ database, secretsKeyring, app: withTerms })
const startCreation = (app: Served, setupToken: string, form: Record<string, string>) =>
  app.request('/auth/first-workspace', {
    method: 'POST',
    headers: { origin: testAuthSettings.appOrigin },
    body: new URLSearchParams({ setupToken, ...form }),
  })
const signedLinkOf = (id = crypto.randomUUID()) => {
  const expiresAtSeconds = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
  const key = createHash('sha512').update(`${testAuthSettings.tokenSecret}:workspace-link`).digest('hex')
  const signature = createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')
  return `${id}.${expiresAtSeconds}.${signature}`
}
const accountOf = (name: string) => ({ sub: `${name}-account`, email: `${name}@gmail.com` })
const freeCreation = async (
  app: Served,
  name: string,
  form: Record<string, string> = {},
  headers: Record<string, string> = {},
) =>
  callbackAfter(
    accountIdp,
    await startCreation(app, '', {
      name: `${name.charAt(0).toUpperCase()}${name.slice(1)} lab`,
      accountProvider: 'oidc',
      ...form,
    }),
    accountOf(name),
    app,
    headers,
  )
const accepted = { acceptsTerms: 'yes' }
const acceptances = () =>
  database.$client<{ workspace: string; email: string; termsUrl: string; privacyUrl: string; isRecent: boolean }[]>`
    select workspaces.name as workspace, users.email, terms_url as "termsUrl", privacy_url as "privacyUrl",
      accepted_at > now() - interval '1 minute' as "isRecent"
    from terms_acceptances join workspaces using (workspace_id) join users on users.id = terms_acceptances.user_id
    order by workspaces.name`
const workspaceNames = async () =>
  (await database.$client<{ name: string }[]>`select name from workspaces order by name`).map(({ name }) => name)
const operatorRequest = (app: Served, path: string) => {
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = crypto.randomUUID()
  const signature = operatorSignatureOf(
    workspaceLinkKeyOf(testAuthSettings.tokenSecret),
    { method: 'GET', pathAndQuery: path, body: '' },
    { timestamp, nonce },
  )
  return app.request(path, { headers: { authorization: `Spyria-Operator ${timestamp}.${nonce}.${signature}` } })
}
const selfServeLogOf = async (app: Served) =>
  (
    (await (await operatorRequest(app, '/operator/log')).json()) as {
      entries: { action: string; workspaceName: string; selfServe: unknown }[]
    }
  ).entries
    .filter(({ action }) => action === 'self_serve_created')
    .map(({ workspaceName, selfServe }) => ({ workspaceName, selfServe }))

beforeEach(async () => {
  await resetDatabase(database)
  await database.$client`truncate workspaces, users cascade`
  await callbackAfter(
    accountIdp,
    await startCreation(withTerms, testAuthSettings.setupToken, { name: 'Olive lab', accountProvider: 'oidc' }),
    accountOf('olive'),
    withTerms,
  )
})

test('with terms and privacy links set, the instance shows them, refuses a free workspace whose creator did not accept them, and records who accepted which links for which workspace', async () => {
  expect(await (await withTerms.request('/auth/mode')).json()).toMatchObject({
    canCreateFreeWorkspace: true,
    legalLinks,
  })
  for (const notAccepted of [{}, { acceptsTerms: 'no' }] as Record<string, string>[]) {
    const refused = await startCreation(withTerms, '', { name: 'Dana lab', accountProvider: 'oidc', ...notAccepted })
    expect(refused.status).toBe(400)
    expect(refused.headers.get('location')).toBeNull()
    expect(await refused.text()).toContain(
      'Accept the Terms of Service and the Privacy Policy to create your workspace.',
    )
  }
  expect((await freeCreation(withTerms, 'dana', accepted)).page).toContain('"status":"signed_in"')
  expect(await workspaceNames()).toEqual(['Dana lab', 'Olive lab'])
  expect([...(await acceptances())]).toEqual([
    { workspace: 'Dana lab', email: 'dana@gmail.com', ...legalLinks, isRecent: true },
  ])
})

test('a creation started before the links were set is refused once they are, so no free workspace is created without its creator accepting them', async () => {
  const started = await startCreation(withoutTerms, '', { name: 'Dana lab', accountProvider: 'oidc' })
  const completed = await callbackAfter(accountIdp, started, accountOf('dana'), withTerms)
  expect(completed.status).toBe(403)
  expect(completed.page).toContain('Accept the Terms of Service and the Privacy Policy to create your workspace.')
  expect(await workspaceNames()).toEqual(['Olive lab'])
})

test('without terms and privacy links, a free workspace needs no acceptance and records none', async () => {
  expect(await (await withoutTerms.request('/auth/mode')).json()).not.toHaveProperty('legalLinks')
  expect((await freeCreation(withoutTerms, 'dana')).page).toContain('"status":"signed_in"')
  expect(await workspaceNames()).toEqual(['Dana lab', 'Olive lab'])
  expect([...(await acceptances())]).toEqual([])
})

test('the first workspace and a workspace created from a link ask for no acceptance and record none, nor any sign-up in the operator log', async () => {
  expect(
    (
      await callbackAfter(
        accountIdp,
        await startCreation(withTerms, signedLinkOf(), { name: 'Umbrella', accountProvider: 'oidc' }),
        accountOf('carol'),
        withTerms,
      )
    ).page,
  ).toContain('"status":"signed_in"')
  expect(await workspaceNames()).toEqual(['Olive lab', 'Umbrella'])
  expect([...(await acceptances())]).toEqual([])
  expect(await selfServeLogOf(withTerms)).toEqual([])
})

test('each free workspace is in the operator log with its creator and whether they came for Team, carried through the sign-in, and the operator list says how each workspace was created', async () => {
  await freeCreation(withTerms, 'dana', { ...accepted, plan: 'team' })
  await freeCreation(withTerms, 'erin', { ...accepted, plan: 'enterprise' })
  await freeCreation(withTerms, 'finn', accepted)
  await callbackAfter(
    accountIdp,
    await startCreation(withTerms, signedLinkOf(), { name: 'Umbrella', accountProvider: 'oidc', plan: 'team' }),
    accountOf('carol'),
    withTerms,
  )
  expect(await selfServeLogOf(withTerms)).toEqual([
    { workspaceName: 'Dana lab', selfServe: { email: 'dana@gmail.com', asksForTeam: true } },
    { workspaceName: 'Erin lab', selfServe: { email: 'erin@gmail.com', asksForTeam: false } },
    { workspaceName: 'Finn lab', selfServe: { email: 'finn@gmail.com', asksForTeam: false } },
  ])
  const { workspaces } = (await (await operatorRequest(withTerms, '/operator/workspaces')).json()) as {
    workspaces: { name: string; createdThrough: string }[]
  }
  expect(workspaces.map(({ name, createdThrough }) => ({ name, createdThrough }))).toEqual([
    { name: 'Olive lab', createdThrough: 'first-workspace' },
    { name: 'Dana lab', createdThrough: 'self-serve' },
    { name: 'Erin lab', createdThrough: 'self-serve' },
    { name: 'Finn lab', createdThrough: 'self-serve' },
    { name: 'Umbrella', createdThrough: 'operator-link' },
  ])
})

test('a new free workspace opens for its creator, and an address that already holds one is refused, signed in to it and told which one to open', async () => {
  const created = await freeCreation(withTerms, 'dana', accepted)
  const [danaLab] = created.sessions
  expect(danaLab).toBeDefined()
  expect(created.page).toContain(`"status":"signed_in","workspaceId":"${danaLab?.workspaceId}"`)
  const refused = await freeCreation(withTerms, 'dana', accepted)
  expect(refused.status).toBe(403)
  expect(refused.page).toContain('This address already created a workspace on the free plan.')
  expect(refused.page).toContain(`"workspaceId":"${danaLab?.workspaceId}"`)
  expect(refused.sessions.map(({ workspaceId }) => workspaceId)).toEqual([danaLab?.workspaceId ?? ''])
  expect(await workspaceNames()).toEqual(['Dana lab', 'Olive lab'])
})

test('free workspaces are limited per client address, as the trusted proxy gives it, then on the whole instance, which logs once that it reached its cap; refused creations create nothing', async () => {
  const limited = billedAppWith({
    legalLinks,
    rateLimits: {
      freeWorkspaces: { count: 2, perMilliseconds: 24 * 60 * 60_000, per: 'address' },
      freeWorkspacesOnInstance: { count: 3, perMilliseconds: 24 * 60 * 60_000, per: 'instance' },
    },
  })
  const from = (address: string) => ({ 'cf-connecting-ip': address })
  const logs = captureLogs()
  try {
    expect((await freeCreation(limited, 'dana', accepted, from('203.0.113.7'))).page).toContain('"signed_in"')
    expect((await freeCreation(limited, 'erin', accepted, from('203.0.113.7'))).page).toContain('"signed_in"')
    const fromSameAddress = await freeCreation(limited, 'finn', accepted, from('203.0.113.7'))
    expect(fromSameAddress.status).toBe(403)
    expect(fromSameAddress.page).toContain(
      'Too many free workspaces were created from your network today: try again later.',
    )
    expect((await freeCreation(limited, 'finn', accepted, from('198.51.100.4'))).page).toContain('"signed_in"')
    for (const name of ['gus', 'hana']) {
      const overTheCap = await freeCreation(limited, name, accepted, from(`192.0.2.${name.length}`))
      expect(overTheCap.status).toBe(403)
      expect(overTheCap.page).toContain('This Spyria is not creating more free workspaces today: try again later.')
    }
    expect(logs.events.filter(({ event }) => event === 'workspace.free_workspaces_cap_reached')).toHaveLength(1)
  } finally {
    logs.restore()
  }
  expect(await workspaceNames()).toEqual(['Dana lab', 'Erin lab', 'Finn lab', 'Olive lab'])
})
