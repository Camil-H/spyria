import { beforeEach, expect, test } from 'bun:test'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { schema } from '@spyria/db/zero'
import { defaultBrowserSettings, externalGuestRoleId } from '@spyria/kernel'
import { workspaceConnectionsPath } from '@spyria/profile/server'
import { createHostSessionHandlers } from '@spyria/runtime/server'
import { auditCsvPath, auditRetentionPath } from '@spyria/usage/server'
import { createApp } from './app.ts'
import { signInThroughWorkspace, signInWithAccount } from './auth/sessions.ts'
import { createdHostSettingsFor, createFakeMachineCloud } from './testing/fake-machine-cloud.ts'
import {
  acme,
  alice,
  aliceInAcme,
  failedWith,
  llmGatewayAt,
  openSharedTestApp,
  rejectionOf,
  requestMutation,
  sessionTokenOf,
  succeeded,
  testAuthSettings,
  waitFor,
  waitingOnLock,
} from './testing/testing.ts'

const { database } = await openSharedTestApp()
beforeEach(async () => {
  await openSharedTestApp()
})

const appBilling = (billing: 'off' | 'stripe') =>
  createApp({
    database,
    ...testAuthSettings,
    billing,
    llmGateway: llmGatewayAt('http://127.0.0.1:9'),
    createdHosts: createdHostSettingsFor(createFakeMachineCloud().machineCloud),
  })
const billed = appBilling('stripe')
const unbilled = appBilling('off')
type App = typeof billed

const putAcmeOn = (plan: 'starter' | 'team' | 'enterprise') =>
  database.$client`
    insert into workspace_plans (workspace_id, plan, changed_at) values (${acme}, ${plan}, now())
    on conflict (workspace_id) do update set plan = excluded.plan`

const memberLimitReached =
  'This workspace has the 5 members of the free plan, pending invites included. An Admin can upgrade to Team to invite more.'
const guestsNotOnPlan = 'The free plan has no external guests. An Admin can upgrade to Team to invite them.'
const customRolesNotOnPlan =
  'The free plan has the built-in roles only. An Admin can upgrade to Team to create custom roles.'
const runtimeHostsNotOnPlan =
  "The free plan runs agents on members' own machines only, not on runtime hosts. An Admin can upgrade to Team to add one."

const inviteToAcme = (app: App, email: string, role = 'member') =>
  requestMutation(app, database, aliceInAcme, 'workspace.inviteMember', {
    workspaceId: acme,
    id: crypto.randomUUID(),
    email,
    role,
  })
const activeInsidersOfAcme = async () =>
  (
    await database.$client<{ count: number }[]>`
      select count(*)::int as count from memberships
      where workspace_id = ${acme} and removed_at is null and role <> ${externalGuestRoleId}`
  )[0]?.count
const pendingInvitesTo = async (email: string) =>
  (
    await database.$client`
      select 1 from invitations where workspace_id = ${acme} and email = ${email}
        and revoked_at is null and accepted_at is null`
  ).length
const postAsAlice = async (app: App, path: string, body: object) => {
  const response = await app.request(path, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await sessionTokenOf(database, acme, alice)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, string> | null }
}

test('As an Admin on the free plan, I invite until members and pending invites reach 5, then the invite is refused with the plan named', async () => {
  await putAcmeOn('starter')
  expect(await activeInsidersOfAcme()).toBe(3)
  expect(await inviteToAcme(billed, 'dana@example.com')).toEqual(succeeded)
  expect(await inviteToAcme(billed, 'eve@example.com')).toEqual(succeeded)
  expect(await inviteToAcme(billed, 'finn@example.com')).toEqual(failedWith(memberLimitReached))
  expect(await pendingInvitesTo('finn@example.com')).toBe(0)
  await database.$client`
    update invitations set expires_at = now() - interval '1 second'
    where workspace_id = ${acme} and email = 'eve@example.com'`
  expect(await inviteToAcme(billed, 'finn@example.com')).toEqual(succeeded)
  expect(await inviteToAcme(billed, 'eve@example.com')).toEqual(failedWith(memberLimitReached))
})

test('As an Admin on the free plan, an external guest invite is refused, whatever the member count', async () => {
  await putAcmeOn('starter')
  expect(await inviteToAcme(billed, 'guest@partner.com', externalGuestRoleId)).toEqual(failedWith(guestsNotOnPlan))
  expect(await pendingInvitesTo('guest@partner.com')).toBe(0)
})

test('a workspace over the free plan keeps its members and refuses only the next one', async () => {
  for (const name of ['dana', 'eve', 'finn'])
    await database.$client`
      with added as (insert into users (id, email) values (${`user-${name}`}, ${`${name}@example.com`}) returning id)
      insert into memberships (workspace_id, user_id, role, display_name) select ${acme}, id, 'member', ${name} from added`
  await putAcmeOn('starter')
  expect(await activeInsidersOfAcme()).toBe(6)
  expect(await inviteToAcme(billed, 'gus@example.com')).toEqual(failedWith(memberLimitReached))
  expect(await activeInsidersOfAcme()).toBe(6)
})

test('Team, Enterprise, a grandfathered workspace and an instance with billing off take every invite, guests included', async () => {
  const inviteSix = async (app: App, prefix: string) => {
    for (const index of [1, 2, 3, 4, 5, 6])
      expect(await inviteToAcme(app, `${prefix}-${index}@example.com`)).toEqual(succeeded)
    expect(await inviteToAcme(app, `${prefix}-guest@partner.com`, externalGuestRoleId)).toEqual(succeeded)
  }
  await inviteSix(billed, 'grandfathered')
  await putAcmeOn('team')
  await inviteSix(billed, 'team')
  await putAcmeOn('enterprise')
  await inviteSix(billed, 'enterprise')
  await putAcmeOn('starter')
  await inviteSix(unbilled, 'unbilled')
})

test('an invite on the free plan waits for the lock on the plan row, so two invites never both take the last seat', async () => {
  await putAcmeOn('starter')
  expect(await inviteToAcme(billed, 'dana@example.com')).toEqual(succeeded)
  let invited: ReturnType<typeof inviteToAcme> | undefined
  await database.$client.begin(async (planHolder) => {
    await planHolder`select 1 from workspace_plans where workspace_id = ${acme} for update`
    invited = inviteToAcme(billed, 'eve@example.com')
    await waitFor(() => waitingOnLock(database))
    await planHolder`
      insert into invitations (workspace_id, id, email, role, invited_by, created_at, expires_at)
      values (${acme}, ${crypto.randomUUID()}, 'finn@example.com', 'member', ${alice}, now(), now() + interval '7 days')`
  })
  expect(await invited).toEqual(failedWith(memberLimitReached))
})

test('As an Admin on the free plan, creating a custom workspace or chat role is refused; on Team it is not', async () => {
  const createRoles = (suffix: string) =>
    Promise.all([
      requestMutation(billed, database, aliceInAcme, 'workspace.createWorkspaceRole', {
        workspaceId: acme,
        id: `reviewers-${suffix}`,
        name: `Reviewers ${suffix}`,
        permissions: ['members.invite'],
      }),
      requestMutation(billed, database, aliceInAcme, 'workspace.createChatRole', {
        workspaceId: acme,
        id: `commenter-${suffix}`,
        name: `Commenter ${suffix}`,
        permissions: ['chat.read'],
      }),
    ])
  await putAcmeOn('starter')
  expect(await createRoles('starter')).toEqual([failedWith(customRolesNotOnPlan), failedWith(customRolesNotOnPlan)])
  expect(
    await database.$client`
      select id from workspace_roles where workspace_id = ${acme} and id = 'reviewers-starter'
      union all select id from chat_roles where workspace_id = ${acme} and id = 'commenter-starter'`,
  ).toHaveLength(0)
  await putAcmeOn('team')
  expect(await createRoles('team')).toEqual([succeeded, succeeded])
})

test('As an Admin on the free plan, a fifth tool server in the catalogue is not refused by the plan, and a sixth is refused before the gateway is called', async () => {
  const catalogue = (index: number) =>
    database.$client`
      insert into workspace_connections (workspace_id, id, name, gateway_name, url, sign_in, tools, is_reviewed)
      values (${acme}, ${`connection-${index}`}, ${`Server ${index}`}, ${`server${index}`}, 'http://fake-mcp/mcp',
        'shared', '[]', true)`
  await database.$client`delete from workspace_connections where workspace_id = ${acme}`
  for (const index of [1, 2, 3, 4]) await catalogue(index)
  const addOne = (app: App) =>
    postAsAlice(app, workspaceConnectionsPath, { name: 'One more', url: 'http://fake-mcp/mcp', signIn: 'shared' })
  await putAcmeOn('starter')
  expect((await addOne(billed)).body?.error).not.toBe('tool_server_limit_reached')
  await database.$client`delete from workspace_connections where workspace_id = ${acme} and name = 'One more'`
  await catalogue(5)
  expect(await addOne(billed)).toEqual({
    status: 403,
    body: {
      error: 'tool_server_limit_reached',
      message: 'This workspace has the 5 tool servers of the free plan. An Admin can upgrade to Team to add more.',
    },
  })
  expect((await addOne(unbilled)).body?.error).not.toBe('tool_server_limit_reached')
  await putAcmeOn('team')
  expect((await addOne(billed)).body?.error).not.toBe('tool_server_limit_reached')
})

test("As an Admin on the free plan, adding or creating a runtime host is refused, and a member's own machine is not", async () => {
  await putAcmeOn('starter')
  const refused = { status: 403, body: { error: 'runtime_hosts_not_on_plan', message: runtimeHostsNotOnPlan } }
  expect(await postAsAlice(billed, '/api/runtime-hosts', { name: 'Home server' })).toEqual(refused)
  expect(
    await postAsAlice(billed, '/api/runtime-hosts/created', { name: 'Builder', size: 'small', idleStopMinutes: 30 }),
  ).toEqual(refused)
  expect(
    await database.$client`select 1 from runtime_hosts where workspace_id = ${acme} and owner_id is null`,
  ).toHaveLength(0)
  expect((await postAsAlice(billed, '/api/runtime-hosts', { personal: true })).status).toBe(201)
  expect((await postAsAlice(unbilled, '/api/runtime-hosts', { name: 'Home server' })).status).toBe(201)
})

test('a workspace host added before the free plan cannot pair once the workspace is on it; a machine still pairs', async () => {
  const { body: host } = await postAsAlice(unbilled, '/api/runtime-hosts', { name: 'Home server' })
  const { body: machine } = await postAsAlice(unbilled, '/api/runtime-hosts', { personal: true })
  await putAcmeOn('starter')
  const handlers = createHostSessionHandlers((work) => zeroDrizzle(schema, database).transaction(work), {
    billing: 'stripe',
  })
  expect(await rejectionOf(handlers.claim(String(host?.code)))).toMatchObject({ code: 'host_not_on_plan' })
  expect((await database.$client`select status from runtime_hosts where id = ${String(host?.id)}`)[0]?.status).toBe(
    'waiting',
  )
  expect(await handlers.claim(String(machine?.code))).toMatchObject({ workspaceId: acme, hostId: machine?.id })
})

test('a workspace host paired on Team is refused at its next hello once the workspace falls to the free plan; a machine still connects', async () => {
  await putAcmeOn('team')
  const { body: host } = await postAsAlice(unbilled, '/api/runtime-hosts', { name: 'Home server' })
  const { body: machine } = await postAsAlice(unbilled, '/api/runtime-hosts', { personal: true })
  const handlers = createHostSessionHandlers((work) => zeroDrizzle(schema, database).transaction(work), {
    billing: 'stripe',
  })
  const paired = await handlers.claim(String(host?.code))
  const pairedMachine = await handlers.claim(String(machine?.code))
  await putAcmeOn('starter')
  const system = {
    cpus: 2,
    memoryBytes: 8 * 1024 ** 3,
    dockerVersion: '29.0.0',
    rootless: false,
    cgroupDriver: 'systemd',
    limitsEnforced: true,
  }
  const connected: unknown[] = []
  expect(
    await rejectionOf(
      handlers.hello({ token: paired.token, system, hostVersion: 'test', protocolVersion: 7 }, (connectedHost) =>
        connected.push(connectedHost),
      ),
    ),
  ).toMatchObject({ code: 'host_not_on_plan' })
  expect(connected).toEqual([])
  expect(
    (
      await handlers.hello(
        { token: pairedMachine.token, system, personal: true, hostVersion: 'test', protocolVersion: 7 },
        () => undefined,
      )
    ).host,
  ).toMatchObject({ workspaceId: acme, hostId: machine?.id })
})

const verifiedIdentity = (email: string) => ({
  confirmedEmail: email,
  issuer: 'https://accounts.example.com',
  subject: `subject-of-${email}`,
  canBindByEmail: true,
})
const inviteDirectly = (email: string, role = 'member') =>
  database.$client`
    insert into invitations (workspace_id, id, email, role, invited_by, created_at, expires_at)
    values (${acme}, ${crypto.randomUUID()}, ${email}, ${role}, ${alice}, now(), now() + interval '7 days')`
const workspaceNameOfAcme = async () =>
  (await database.$client<{ name: string }[]>`select name from workspaces where workspace_id = ${acme}`)[0]?.name

test('signing in with an invite to a free workspace that already has 5 members is refused with its name, and the invite stays pending', async () => {
  for (const email of ['dana@example.com', 'eve@example.com', 'finn@example.com']) await inviteDirectly(email)
  await putAcmeOn('starter')
  expect(
    (await signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe')).joinRefusal,
  ).toBeUndefined()
  expect((await signInWithAccount(database, verifiedIdentity('eve@example.com'), 'stripe')).joinRefusal).toBeUndefined()
  expect(await activeInsidersOfAcme()).toBe(5)
  const refused = await signInWithAccount(database, verifiedIdentity('finn@example.com'), 'stripe')
  expect(refused.joinRefusal?.message).toBe(
    `${await workspaceNameOfAcme()} has the 5 members of the free plan, so you cannot join it yet. An Admin of it can upgrade to Team to let you in.`,
  )
  expect(await activeInsidersOfAcme()).toBe(5)
  expect(await pendingInvitesTo('finn@example.com')).toBe(1)
  expect((await signInWithAccount(database, verifiedIdentity('finn@example.com'), 'off')).joinRefusal).toBeUndefined()
  expect(await activeInsidersOfAcme()).toBe(6)
})

test('an external guest invited before the free plan cannot join through it, and the invite stays pending', async () => {
  await inviteDirectly('guest@partner.com', externalGuestRoleId)
  await putAcmeOn('starter')
  const refused = await signInWithAccount(database, verifiedIdentity('guest@partner.com'), 'stripe')
  expect(refused.joinRefusal?.message).toBe(
    `${await workspaceNameOfAcme()} is on the free plan, which has no external guests. An Admin of it can upgrade to Team to let you in.`,
  )
  expect(await pendingInvitesTo('guest@partner.com')).toBe(1)
})

test('signing in through the workspace sign-in of a full free workspace is refused too', async () => {
  for (const email of ['dana@example.com', 'eve@example.com', 'gus@example.com']) await inviteDirectly(email)
  await putAcmeOn('starter')
  for (const email of ['dana@example.com', 'eve@example.com'])
    await signInWithAccount(database, verifiedIdentity(email), 'stripe')
  const issuer = 'https://sso.acme.example'
  await database.$client`
    insert into workspace_sso (workspace_id, preset, issuer, client_id, encrypted_client_secret, updated_at)
    values (${acme}, 'oidc', ${issuer}, 'spyria-acme', 'sealed', now())`
  const throughWorkspace = await signInThroughWorkspace(
    database,
    { workspaceId: acme, issuer },
    { ...verifiedIdentity('gus@example.com'), issuer },
    'stripe',
  )
  expect(throughWorkspace.joinRefusal?.message).toContain('has the 5 members of the free plan')
  expect(await activeInsidersOfAcme()).toBe(5)
  expect(await pendingInvitesTo('gus@example.com')).toBe(1)
})

const auditExportNotOnPlan =
  'Exporting the audit log is part of the Enterprise plan. Ask the people who run this Spyria to upgrade.'
const auditRetentionNotOnPlan =
  'Keeping audit records for less time is part of the Enterprise plan: on this plan they can be kept longer, or forever. Ask the people who run this Spyria to upgrade.'
const browserSiteRulesNotOnPlan =
  'Allowing and blocking sites is part of the Enterprise plan. The lists already saved stay in force, and addresses can be removed from them.'

const exportAuditAsAlice = async (app: App) => {
  const response = await app.request(auditCsvPath, {
    headers: { authorization: `Bearer ${await sessionTokenOf(database, acme, alice)}` },
  })
  return { status: response.status, body: await response.text() }
}
const saveBrowserAsAlice = (app: App, settings: object) =>
  requestMutation(app, database, aliceInAcme, 'workspace.setBrowserSettings', {
    workspaceId: acme,
    settings: { ...defaultBrowserSettings, ...settings },
  })
const storedBrowserOfAcme = async () =>
  (await database.$client`select browser from workspaces where workspace_id = ${acme}`)[0]?.browser

test('As an Admin on Starter or Team, exporting the audit log is refused with the plan named; on Enterprise, grandfathered or with billing off it downloads', async () => {
  for (const plan of ['starter', 'team'] as const) {
    await putAcmeOn(plan)
    expect(await exportAuditAsAlice(billed)).toEqual({
      status: 403,
      body: JSON.stringify({ error: 'audit_export_not_on_plan', message: auditExportNotOnPlan }),
    })
    expect((await exportAuditAsAlice(unbilled)).status).toBe(200)
  }
  await putAcmeOn('enterprise')
  const exported = await exportAuditAsAlice(billed)
  expect(exported.status).toBe(200)
  expect(exported.body.split('\n')[0]).toContain(',')
})

test('As an Admin below Enterprise, changing how long audit records are kept is refused and nothing changes; on Enterprise it is saved', async () => {
  await putAcmeOn('team')
  expect(await postAsAlice(billed, auditRetentionPath, { retentionDays: 30 })).toEqual({
    status: 403,
    body: { error: 'audit_retention_not_on_plan', message: auditRetentionNotOnPlan },
  })
  expect(await database.$client`select 1 from audit_settings where workspace_id = ${acme}`).toHaveLength(0)
  expect((await postAsAlice(billed, auditRetentionPath, { retentionDays: null })).status).toBe(200)
  await putAcmeOn('enterprise')
  expect((await postAsAlice(billed, auditRetentionPath, { retentionDays: 30 })).status).toBe(200)
  expect(
    (await database.$client`select retention_days from audit_settings where workspace_id = ${acme}`)[0]?.retention_days,
  ).toBe(30)
})

test('As an Admin on Team, adding an allowed or blocked site is refused, removing one is not, and the other browser settings still save', async () => {
  await database.$client`
    update workspaces set browser = ${JSON.stringify({ ...defaultBrowserSettings, blockedSites: ['ads.example.com'] })}::jsonb
    where workspace_id = ${acme}`
  await putAcmeOn('team')
  expect(
    await saveBrowserAsAlice(billed, { allowedSites: ['docs.example.com'], blockedSites: ['ads.example.com'] }),
  ).toEqual(failedWith(browserSiteRulesNotOnPlan))
  expect(await storedBrowserOfAcme()).toMatchObject({ allowedSites: [], blockedSites: ['ads.example.com'] })
  expect(await saveBrowserAsAlice(billed, { blockedSites: ['ads.example.com'], downloads: false })).toEqual(succeeded)
  expect(await saveBrowserAsAlice(billed, { blockedSites: [] })).toEqual(succeeded)
  expect(await storedBrowserOfAcme()).toMatchObject({ blockedSites: [] })
  expect(await saveBrowserAsAlice(unbilled, { allowedSites: ['docs.example.com'] })).toEqual(succeeded)
  await putAcmeOn('enterprise')
  expect(await saveBrowserAsAlice(billed, { allowedSites: ['wiki.example.com'] })).toEqual(succeeded)
  expect(await storedBrowserOfAcme()).toMatchObject({ allowedSites: ['wiki.example.com'] })
})

test('As an Admin of a workspace that fell from Enterprise to Team, I can keep audit records longer or forever, but not for less time', async () => {
  const retentionOfAcme = async () =>
    (await database.$client`select retention_days from audit_settings where workspace_id = ${acme}`)[0]?.retention_days
  await putAcmeOn('enterprise')
  expect((await postAsAlice(billed, auditRetentionPath, { retentionDays: 30 })).status).toBe(200)
  await putAcmeOn('team')
  expect(await postAsAlice(billed, auditRetentionPath, { retentionDays: 10 })).toEqual({
    status: 403,
    body: { error: 'audit_retention_not_on_plan', message: auditRetentionNotOnPlan },
  })
  expect(await retentionOfAcme()).toBe(30)
  expect((await postAsAlice(billed, auditRetentionPath, { retentionDays: 90 })).status).toBe(200)
  expect(await retentionOfAcme()).toBe(90)
  expect((await postAsAlice(billed, auditRetentionPath, { retentionDays: null })).status).toBe(200)
  expect(await retentionOfAcme()).toBeNull()
})
