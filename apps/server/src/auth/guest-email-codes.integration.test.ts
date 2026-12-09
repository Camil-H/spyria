import { afterAll, beforeEach, expect, test } from 'bun:test'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { schema } from '@spyria/db/zero'
import { workspaceId as spyriaWorkspaceId } from '@spyria/kernel'
import { createApp } from '../app.ts'
import { createSmtpMailer } from '../mail/mailer.ts'
import { rateBudgets } from '../rate-limits.ts'
import { startFakeSmtp } from '../testing/fake-smtp.ts'
import { cookieHeaderOf, fakeIdpSignInOf } from '../testing/sign-in.ts'
import {
  captureLogs,
  everyStoredText,
  openSharedTestApp,
  requestMutationWith,
  succeeded,
  testAuthSettings,
  testSecretsKeyring,
  waitFor,
  workspaceEventsOf,
} from '../testing/testing.ts'
import { issueSessionToken } from './session-tokens.ts'
import { openSessions, sessionJobs } from './sessions.ts'

const { database } = await openSharedTestApp()
const smtp = startFakeSmtp()
afterAll(() => smtp.stop())
const mailer = createSmtpMailer({ smtpUrl: `smtp://127.0.0.1:${smtp.port}`, from: 'Spyria <no-reply@spyria.test>' })
const appWith = (settings: Partial<Parameters<typeof createApp>[0]> = {}) =>
  createApp({ database, ...testAuthSettings, authMode: 'sso', secretsKeyring: testSecretsKeyring, mailer, ...settings })
const app = appWith()

const ana = 'member-ana'
const dee = 'member-dee'
const hal = 'member-hal'
const kim = 'member-kim'
const { addWorkspace } = fakeIdpSignInOf({ database, secretsKeyring: testSecretsKeyring, app })
const enforceSso = (workspaceId: string) =>
  database.$client`
    insert into workspace_sso (workspace_id, preset, issuer, client_id, encrypted_client_secret, updated_at)
    values (${workspaceId}, 'oidc', ${`https://idp.example/${workspaceId}`}, ${`spyria-${workspaceId}`}, 'sealed', now())`
const claimDomain = (workspaceId: string, domain: string, isVerified: boolean) =>
  database.$client`
    insert into domain_claims (workspace_id, domain, token, created_at, verified_at)
    values (${workspaceId}, ${domain}, ${crypto.randomUUID()}, now(), case when ${isVerified} then now() end)`
const invite = (workspaceId: string, email: string, role = 'external-guest') =>
  database.$client`
    insert into invitations (workspace_id, id, email, role, invited_by, created_at, expires_at)
    values (${workspaceId}, ${crypto.randomUUID()}, ${email}, ${role},
      (select created_by from workspaces where workspace_id = ${workspaceId}), now(), now() + interval '7 days')`

beforeEach(async () => {
  await openSharedTestApp()
  smtp.mails.splice(0)
  await database.$client`
    insert into users (id, email) values (${ana}, 'ana@umbrella.com'), (${dee}, 'dee@tyrell.com'),
      (${hal}, 'hal@gmail.com'), (${kim}, 'kim@gmail.com')`
  await addWorkspace('umbrella', ana)
  await enforceSso('umbrella')
  await claimDomain('umbrella', 'umbrella.com', true)
  await addWorkspace('tyrell', dee)
  await enforceSso('tyrell')
  await claimDomain('tyrell', 'tyrell.com', true)
  await addWorkspace('side', ana)
  await addWorkspace('wayne', dee)
  await enforceSso('wayne')
  await claimDomain('wayne', 'wayne.com', false)
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name, access_expires_at)
    values ('tyrell', ${hal}, 'external-guest', 'Hal', null),
      ('umbrella', ${kim}, 'external-guest', 'Kim', now() - interval '1 minute')`
})

const post = (path: string, body: object, server = app, headers: Record<string, string> = {}) =>
  server.request(path, {
    method: 'POST',
    headers: { origin: testAuthSettings.appOrigin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
const requestCode = (email: string, server = app) => post('/auth/email-code', { email }, server)
const checkCode = (email: string, code: string, server = app) =>
  post('/auth/email-code/verify', { email, code }, server)
const answerOf = async (response: Response) => ({ status: response.status, body: await response.text() })
const mailsTo = (email: string) => smtp.mails.filter((mail) => mail.to === email)
const codeMailedTo = async (email: string, mailCount = 1) => {
  await waitFor(() => mailsTo(email).length >= mailCount)
  const [, first, second] =
    mailsTo(email)
      .at(-1)
      ?.text.match(/(\d{4}) (\d{4})/) ?? []
  return `${first}${second}`
}
const anotherCodeThan = (code: string) => `${code.slice(0, 7)}${(Number(code.at(-1)) + 1) % 10}`
const refused = { status: 'refused', message: 'This code is not valid or has expired: ask for a new one.' }
const storedCodeEmails = async () =>
  (await database.$client<{ email: string }[]>`select distinct email from guest_email_codes order by email`).map(
    ({ email }) => email,
  )
const userIdOf = async (email: string) =>
  (await database.$client<{ id: string }[]>`select id from users where email = ${email}`)[0]?.id ?? ''

test('a code reaches only an external guest of a workspace enforcing SSO with a verified domain, and every address gets the same answer', async () => {
  await invite('umbrella', 'gus@gmail.com')
  await invite('umbrella', 'ivy@gmail.com', 'member')
  await invite('tyrell', 'ana@umbrella.com')
  await invite('side', 'jo@gmail.com')
  await invite('wayne', 'jo@gmail.com')
  const ineligible = ['stranger@gmail.com', 'ivy@gmail.com', 'ana@umbrella.com', 'jo@gmail.com', 'kim@gmail.com']

  const answers = [
    ...(await Promise.all(ineligible.map(async (email) => answerOf(await requestCode(email))))),
    await answerOf(await requestCode(' GUS@gmail.com ')),
    await answerOf(await requestCode('hal@gmail.com')),
  ]

  expect(answers).toEqual(Array(answers.length).fill({ status: 202, body: '' }))
  await codeMailedTo('gus@gmail.com')
  await codeMailedTo('hal@gmail.com')
  expect(await storedCodeEmails()).toEqual(['gus@gmail.com', 'hal@gmail.com'])
  expect(smtp.mails.map(({ to }) => to).toSorted()).toEqual(['gus@gmail.com', 'hal@gmail.com'])
  const [gusMail] = mailsTo('gus@gmail.com')
  expect(gusMail?.subject).toBe('Your Spyria sign-in code')
  expect(gusMail?.from).toBe('Spyria <no-reply@spyria.test>')
  expect(gusMail?.text).toContain('localhost as a guest of umbrella')
  expect(mailsTo('hal@gmail.com')[0]?.text).toContain('as a guest of tyrell')
})

test('a correct code opens only the eligible workspaces, as an external guest for 12 hours, accepts the pending invite and works once', async () => {
  await invite('umbrella', 'gus@gmail.com')
  await invite('tyrell', 'gus@gmail.com')
  await invite('side', 'gus@gmail.com', 'member')
  await requestCode('gus@gmail.com')
  const code = await codeMailedTo('gus@gmail.com')
  expect(mailsTo('gus@gmail.com')[0]?.text).toContain('as a guest of umbrella, tyrell')

  const signedIn = await checkCode('gus@gmail.com', `${code.slice(0, 4)} ${code.slice(4)}`)

  expect(await signedIn.json()).toEqual({ status: 'signed_in' })
  const gus = await userIdOf('gus@gmail.com')
  expect(
    await database.$client`
      select workspace_id as "workspaceId", provider_workspace_id as "providerWorkspaceId",
        expires_at - signed_in_at = interval '12 hours' as "lastsTwelveHours"
      from sessions where user_id = ${gus} order by workspace_id`,
  ).toEqual([
    { workspaceId: 'tyrell', providerWorkspaceId: null, lastsTwelveHours: true },
    { workspaceId: 'umbrella', providerWorkspaceId: null, lastsTwelveHours: true },
  ] as never)
  const sessions = await (await app.request('/auth/sessions', { headers: { cookie: cookieHeaderOf(signedIn) } })).json()
  expect(sessions.sessions.map(({ workspaceId }: { workspaceId: string }) => workspaceId)).toEqual([
    'umbrella',
    'tyrell',
  ])
  expect(
    await database.$client`
      select workspace_id as "workspaceId", role from memberships where user_id = ${gus} order by workspace_id`,
  ).toEqual([
    { workspaceId: 'tyrell', role: 'external-guest' },
    { workspaceId: 'umbrella', role: 'external-guest' },
  ] as never)
  expect(
    await database.$client`select workspace_id as "workspaceId" from invitations
      where email = 'gus@gmail.com' and accepted_at is null`,
  ).toEqual([{ workspaceId: 'side' }] as never)
  expect(await database.$client`select 1 from account_identities where user_id = ${gus}`).toHaveLength(0)
  expect((await workspaceEventsOf(database, 'umbrella')).filter(({ type }) => type === 'member.signed_in')).toEqual([
    { type: 'member.signed_in', actorId: gus, payload: { memberId: gus, method: 'email_code' } },
  ])

  expect(await (await checkCode('gus@gmail.com', code)).json()).toEqual(refused)
})

test('a live external guest signs in with a code, and a guest whose access ended gets none', async () => {
  await requestCode('hal@gmail.com')
  await requestCode('kim@gmail.com')
  const code = await codeMailedTo('hal@gmail.com')
  expect(await (await checkCode('hal@gmail.com', code)).json()).toEqual({ status: 'signed_in' })
  expect(await database.$client`select workspace_id as "workspaceId" from sessions where user_id = ${hal}`).toEqual([
    { workspaceId: 'tyrell' },
  ] as never)
  expect(mailsTo('kim@gmail.com')).toEqual([])
  expect(await (await checkCode('kim@gmail.com', '00000000')).json()).toEqual(refused)
})

test('a wrong, expired or replaced code is refused, and five wrong codes end the code', async () => {
  await invite('umbrella', 'gus@gmail.com')
  await requestCode('gus@gmail.com')
  const replaced = await codeMailedTo('gus@gmail.com')
  await requestCode('gus@gmail.com')
  const current = await codeMailedTo('gus@gmail.com', 2)
  const replacedCheck = await checkCode('gus@gmail.com', replaced)
  expect({ status: replacedCheck.status, body: await replacedCheck.json() }).toEqual({ status: 401, body: refused })
  await database.$client`update guest_email_codes set expires_at = now() - interval '1 second'`
  expect(await (await checkCode('gus@gmail.com', current)).json()).toEqual(refused)
  await zeroDrizzle(schema, database).transaction((tx) =>
    sessionJobs['sessions.sweep'](tx, spyriaWorkspaceId('umbrella')),
  )
  expect(await storedCodeEmails()).toEqual([])

  await requestCode('gus@gmail.com')
  const tried = await codeMailedTo('gus@gmail.com', 3)
  for (let attempt = 1; attempt <= 5; attempt++)
    expect(await (await checkCode('gus@gmail.com', anotherCodeThan(tried))).json()).toEqual(refused)
  expect(await storedCodeEmails()).toEqual([])
  expect(await (await checkCode('gus@gmail.com', tried)).json()).toEqual(refused)

  await requestCode('gus@gmail.com')
  const fresh = await codeMailedTo('gus@gmail.com', 4)
  for (let attempt = 1; attempt <= 4; attempt++) await checkCode('gus@gmail.com', anotherCodeThan(fresh))
  expect(await (await checkCode('gus@gmail.com', fresh)).json()).toEqual({ status: 'signed_in' })
  expect(
    await database.$client`select 1 from sessions where user_id = ${await userIdOf('gus@gmail.com')}`,
  ).toHaveLength(1)
})

test('requesting and checking codes are rate limited per address and per client', async () => {
  const limitedTo = (count: number) => ({ count, perMilliseconds: 3_600_000, per: 'address' as const })
  const perEmail = appWith({
    rateLimits: {
      ...testAuthSettings.rateLimits,
      emailCodeRequestsPerEmail: limitedTo(2),
      emailCodeChecksPerEmail: limitedTo(2),
    },
  })
  expect((await requestCode('gus@gmail.com', perEmail)).status).toBe(202)
  expect((await requestCode('GUS@gmail.com', perEmail)).status).toBe(202)
  expect((await requestCode('gus@gmail.com', perEmail)).status).toBe(429)
  expect((await requestCode('eve@gmail.com', perEmail)).status).toBe(202)
  expect((await checkCode('gus@gmail.com', '12345678', perEmail)).status).toBe(401)
  expect((await checkCode('gus@gmail.com', '12345678', perEmail)).status).toBe(401)
  expect((await checkCode('gus@gmail.com', '12345678', perEmail)).status).toBe(429)
  expect((await checkCode('eve@gmail.com', '12345678', perEmail)).status).toBe(401)

  const perClient = appWith({
    rateLimits: { ...testAuthSettings.rateLimits, emailCodeRequests: limitedTo(1), emailCodeChecks: limitedTo(1) },
  })
  expect((await requestCode('gus@gmail.com', perClient)).status).toBe(202)
  expect((await requestCode('eve@gmail.com', perClient)).status).toBe(429)
  expect((await checkCode('gus@gmail.com', '12345678', perClient)).status).toBe(401)
  expect((await checkCode('eve@gmail.com', '12345678', perClient)).status).toBe(429)
  expect(rateBudgets.emailCodeRequestsPerEmail.count).toBeLessThan(rateBudgets.emailCodeRequests.count)
})

test('the code and the address appear in no log line, response, event or stored text', async () => {
  const logs = captureLogs()
  try {
    await invite('umbrella', 'gus@gmail.com')
    const responses = [await answerOf(await requestCode('gus@gmail.com'))]
    const code = await codeMailedTo('gus@gmail.com')
    responses.push(await answerOf(await checkCode('gus@gmail.com', anotherCodeThan(code))))
    responses.push(await answerOf(await checkCode('gus@gmail.com', code)))
    responses.push(await answerOf(await checkCode('gus@gmail.com', code)))

    expect(responses.map(({ status }) => status)).toEqual([202, 401, 200, 401])
    expect(JSON.stringify(responses)).not.toContain(code)
    const refusals = logs.events.filter(({ event }) => event === 'auth.email_code_refused')
    expect(refusals).toHaveLength(2)
    expect(JSON.stringify(logs.events)).not.toContain(code)
    expect(JSON.stringify(logs.events)).not.toContain('gus@gmail.com')
    expect(JSON.stringify(await workspaceEventsOf(database, 'umbrella'))).not.toContain(code)
    expect(await everyStoredText(database)).not.toContain(code)
  } finally {
    logs.restore()
  }
})

test('without email sending, or from another origin, Spyria offers no code', async () => {
  await invite('umbrella', 'gus@gmail.com')
  const withoutMailer = appWith({ mailer: undefined })
  expect((await requestCode('gus@gmail.com', withoutMailer)).status).toBe(404)
  expect((await checkCode('gus@gmail.com', '12345678', withoutMailer)).status).toBe(404)
  expect(
    (await post('/auth/email-code', { email: 'gus@gmail.com' }, app, { origin: 'https://elsewhere.example' })).status,
  ).toBe(403)
  expect(await storedCodeEmails()).toEqual([])
})

test('with email sending and no Google or Microsoft sign-in, an Admin invites an external guest into a workspace enforcing SSO', async () => {
  const [session] = await openSessions(database, ana, 'umbrella', 'umbrella')
  const { token } = await issueSessionToken(testAuthSettings.tokenSecret, session ?? ({} as never))
  expect(
    await requestMutationWith(app, token, 'workspace.inviteMember', {
      workspaceId: 'umbrella',
      id: crypto.randomUUID(),
      email: 'gus@gmail.com',
      role: 'external-guest',
      accessDays: null,
    }),
  ).toEqual(succeeded)
})

test('a code session stays in the workspaces of its code: it creates no workspace, lists no other workspace and opens no other session', async () => {
  const gus = 'member-gus'
  await database.$client`insert into users (id, email) values (${gus}, 'gus@gmail.com')`
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name) values ('side', ${gus}, 'member', 'Gus')`
  await invite('umbrella', 'gus@gmail.com')
  await requestCode('gus@gmail.com')
  const signedIn = await checkCode('gus@gmail.com', await codeMailedTo('gus@gmail.com'))
  const { sessions } = (await (
    await app.request('/auth/sessions', { headers: { cookie: cookieHeaderOf(signedIn) } })
  ).json()) as { sessions: { workspaceId: string; token: string }[] }
  expect(sessions.map(({ workspaceId }) => workspaceId)).toEqual(['umbrella'])
  const codeToken = sessions[0]?.token ?? ''

  expect(
    await requestMutationWith(app, codeToken, 'workspace.createWorkspace', {
      workspaceId: 'umbrella',
      id: 'workspace-new',
      name: 'Initech',
    }),
  ).toEqual(expect.objectContaining({ message: expect.stringContaining('A code sent by email opens only') }))

  const [accountSession] = await openSessions(database, gus, 'side')
  const { token: accountToken } = await issueSessionToken(testAuthSettings.tokenSecret, accountSession ?? ({} as never))
  const workspacesQueryOf = async (token: string) =>
    JSON.stringify(
      await (
        await app.request('/api/query', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify(['transform', [{ id: 'workspaces', name: 'workspaces', args: [] }]]),
        })
      ).json(),
    )
  expect(await workspacesQueryOf(codeToken)).toContain('"umbrella"')
  expect(await workspacesQueryOf(accountToken)).not.toContain('"side"')

  const hopped = await app.request('/auth/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${codeToken}`, origin: testAuthSettings.appOrigin },
    body: JSON.stringify({ workspaceId: 'side' }),
  })
  expect(hopped.status).toBe(403)
  expect(
    await database.$client`select workspace_id as "workspaceId" from sessions where user_id = ${gus} order by workspace_id`,
  ).toEqual([{ workspaceId: 'side' }, { workspaceId: 'umbrella' }] as never)
})
