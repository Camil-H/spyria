import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatId } from '@spyria/kernel'
import { appJwtOf, createGitHubApi } from './github/github-api.ts'
import { fakeGitHubAppId, fakeGitHubClientId, fakeGitHubClientSecret, fakeGitHubLogin } from './testing/fake-github.ts'
import { startGitHubStack } from './testing/github-stack.ts'
import {
  acme,
  addLlmKey,
  alice,
  aliceInAcme,
  bob,
  bobInAcme,
  captureLogs,
  failedWith,
  issueTestSession,
  lee,
  succeeded,
  waitFor,
  waitingOnLock,
  workspaceEventsOf,
} from './testing/testing.ts'

const {
  stack,
  fakeGitHub,
  secretBox,
  requestWithText: request,
  appSettingsWith,
  ensureGitHubApp,
  disconnectGitHub,
  githubCallbackOf,
  newDevChat,
  promptAndWait,
} = await startGitHubStack({ llm: { model: 'openai/mistral/codestral-latest' } })
const { app, database } = stack
const webhookSecret = 'whsec-integration-0123'
const appSettings = appSettingsWith(webhookSecret)

const appRow = async () =>
  (await database.$client`select * from github_apps where workspace_id = ${acme}`)[0] as Record<string, string>
const connectionRow = async () =>
  (await database.$client`select * from github_connections where workspace_id = ${acme} and user_id = ${alice}`)[0]
const repositoryRestrictions = async () =>
  (await database.$client`select repository_restrictions from workspaces where workspace_id = ${acme}`)[0]
    ?.repository_restrictions
const githubEvents = async () => (await workspaceEventsOf(database)).filter(({ type }) => type.startsWith('github.'))

test('GitHub App settings: admins only, secrets required at first, sealed at rest, never returned, rotations recorded, refused credentials refused, configured readable without secrets', async () => {
  await database.$client`delete from github_apps where workspace_id = ${acme}`
  for (const member of [alice, bob, lee]) await disconnectGitHub(member)
  const githubEventsBefore = (await githubEvents()).length
  for (const [method, path, body] of [
    ['GET', '/api/github-settings'],
    ['POST', '/api/github-settings', appSettings],
    ['GET', '/api/github-settings/configured'],
  ] as const)
    expect(await request(bob, method, path, body)).toMatchObject({
      status: 403,
      body: {
        error: 'missing_workspace_permission',
        message: 'Your workspace role does not allow this: Connect GitHub',
      },
    })
  expect(await request(alice, 'GET', '/api/github-settings')).toMatchObject({ status: 200, body: { settings: null } })
  expect(await request(alice, 'GET', '/api/github-settings/configured')).toEqual({
    status: 200,
    text: '{"configured":false}',
    body: { configured: false },
  })
  expect(await request(alice, 'POST', '/api/github-settings', { ...appSettings, webhookSecret: '' })).toMatchObject({
    status: 400,
    body: { error: 'invalid_github_settings', message: 'A webhook secret is required' },
  })
  expect(
    await request(alice, 'POST', '/api/github-settings', { ...appSettings, privateKey: 'not a key' }),
  ).toMatchObject({ status: 400, body: { message: 'The private key is not a PEM key' } })
  expect(await request(alice, 'POST', '/api/github-settings', { ...appSettings, appId: '999' })).toMatchObject({
    status: 422,
    body: { error: 'github_refused', message: 'GitHub refused: Bad credentials (401)' },
  })
  expect(await appRow()).toBeUndefined()

  const saved = await request(alice, 'POST', '/api/github-settings', appSettings)
  expect(saved).toMatchObject({ status: 200 })
  expect(saved.body.settings).toEqual({
    appId: fakeGitHubAppId,
    clientId: fakeGitHubClientId,
    repositories: [
      { fullName: 'acme/app', defaultBranch: 'main' },
      { fullName: 'acme/docs', defaultBranch: 'main' },
    ],
    listingFailure: null,
    memberAccounts: [
      { memberId: alice, name: 'Alice', login: null, needsReconnection: false },
      { memberId: bob, name: 'Bob', login: null, needsReconnection: false },
      { memberId: lee, name: 'Lee', login: null, needsReconnection: false },
    ],
  })
  const read = await request(alice, 'GET', '/api/github-settings')
  expect(await request(alice, 'GET', '/api/github-settings/configured')).toEqual({
    status: 200,
    text: '{"configured":true}',
    body: { configured: true },
  })
  for (const secret of [fakeGitHubClientSecret, webhookSecret, 'PRIVATE KEY'])
    for (const shown of [saved.text, read.text]) expect(shown).not.toContain(secret)
  const sealed = await appRow()
  expect(JSON.stringify(sealed)).not.toContain(webhookSecret)
  expect(JSON.stringify(sealed)).not.toContain('PRIVATE KEY')
  expect(await secretBox.open(sealed.encrypted_webhook_secret ?? '')).toBe(webhookSecret)
  expect(await secretBox.open(sealed.encrypted_private_key ?? '')).toBe(fakeGitHub.appPrivateKey.trim())

  expect(
    await request(alice, 'POST', '/api/github-settings', {
      appId: fakeGitHubAppId,
      clientId: fakeGitHubClientId,
      webhookSecret: 'whsec-rotated',
    }),
  ).toMatchObject({ status: 200 })
  const rotated = await appRow()
  expect(await secretBox.open(rotated.encrypted_webhook_secret ?? '')).toBe('whsec-rotated')
  expect(rotated.encrypted_private_key).toBe(sealed.encrypted_private_key ?? '')
  expect(
    (await githubEvents()).slice(githubEventsBefore).map(({ type, actorId, payload }) => ({ type, actorId, payload })),
  ).toEqual([
    { type: 'github.configured', actorId: alice, payload: { appId: fakeGitHubAppId, clientId: fakeGitHubClientId } },
    { type: 'github.secret_rotated', actorId: alice, payload: { secrets: ['webhookSecret'] } },
  ])
})

test('a member connects GitHub through the user OAuth: tokens sealed server-side, refreshed when expired, retried after GitHub fails, Needs reconnection when the refresh token is refused', async () => {
  await ensureGitHubApp(webhookSecret)
  for (const member of [alice, bob]) await disconnectGitHub(member)
  expect(await request(alice, 'GET', '/api/github/connection')).toMatchObject({ body: { connection: null } })
  const started = await request(alice, 'POST', '/api/github/connection/connect')
  const authorizeUrl = new URL(started.body.authorizeUrl)
  expect(authorizeUrl.origin).toBe(fakeGitHub.urls.webUrl)
  expect(authorizeUrl.searchParams.get('redirect_uri')).toBe('http://localhost:5190/auth/github/callback')
  const authorized = await fetch(authorizeUrl, { redirect: 'manual' })
  const callback = new URL(authorized.headers.get('location') ?? '')
  const browserOf = async (userId: string) => ({
    headers: { cookie: `spyria_s_${acme}=${(await issueTestSession(database, acme, userId)).sessionId}` },
  })
  const alicesBrowser = await browserOf(alice)
  const tampered = await app.request(
    `${callback.pathname}?code=${callback.searchParams.get('code')}&state=x.y`,
    alicesBrowser,
  )
  expect(tampered.status).toBe(400)
  for (const otherBrowser of [await browserOf(bob), {}])
    expect((await app.request(`${callback.pathname}${callback.search}`, otherBrowser)).status).toBe(400)
  expect(await connectionRow()).toBeUndefined()
  const page = await app.request(`${callback.pathname}${callback.search}`, alicesBrowser)
  expect(page.status).toBe(200)
  expect(await page.text()).toContain('GitHub is connected')
  expect(await request(alice, 'GET', '/api/github/connection')).toMatchObject({
    body: { connection: { login: fakeGitHubLogin, state: 'connected' } },
  })
  const stored = await connectionRow()
  expect(stored?.encrypted_access_token).not.toStartWith('ghu_')
  expect(await secretBox.open(stored?.encrypted_access_token)).toStartWith('ghu_')
  expect(await secretBox.open(stored?.encrypted_refresh_token)).toStartWith('ghr_')
  expect(await request(bob, 'GET', '/api/github/connection')).toMatchObject({ body: { connection: null } })
  const accounts = (await request(alice, 'GET', '/api/github-settings')).body.settings.memberAccounts
  expect(accounts).toContainEqual({ memberId: alice, name: 'Alice', login: fakeGitHubLogin, needsReconnection: false })
  expect(accounts).toContainEqual({ memberId: bob, name: 'Bob', login: null, needsReconnection: false })
  expect(JSON.stringify(accounts)).not.toContain('ghu_')
  expect((await request(bob, 'GET', '/api/github-settings')).status).toBe(403)

  await database.$client`update github_connections set access_expires_at = now() - interval '1 minute'`
  expect(await request(alice, 'GET', '/api/github/connection')).toMatchObject({
    body: { connection: { state: 'connected' } },
  })
  const refreshed = await connectionRow()
  expect(await secretBox.open(refreshed?.encrypted_access_token)).not.toBe(
    await secretBox.open(stored?.encrypted_access_token),
  )
  expect(new Date(refreshed?.access_expires_at).getTime()).toBeGreaterThan(Date.now())

  fakeGitHub.failRefreshesWith(502)
  try {
    await database.$client`update github_connections set access_expires_at = now() - interval '1 minute'`
    expect(await request(alice, 'GET', '/api/github/connection')).toMatchObject({
      body: { connection: { login: fakeGitHubLogin, state: 'connected' } },
    })
    expect((await connectionRow())?.needs_reconnection).toBe(false)
  } finally {
    fakeGitHub.failRefreshesWith(null)
  }
  expect(await request(alice, 'GET', '/api/github/connection')).toMatchObject({
    body: { connection: { state: 'connected' } },
  })
  expect(new Date((await connectionRow())?.access_expires_at).getTime()).toBeGreaterThan(Date.now())

  fakeGitHub.revokeRefreshTokens()
  await database.$client`update github_connections set access_expires_at = now() - interval '1 minute'`
  expect(await request(alice, 'GET', '/api/github/connection')).toMatchObject({
    body: { connection: { login: fakeGitHubLogin, state: 'needs_reconnection' } },
  })
  expect(await request(alice, 'POST', '/api/github/connection/disconnect')).toMatchObject({ status: 200 })
  expect(await connectionRow()).toBeUndefined()
})

test('a refresh waiting on a disconnect in progress stores nothing, so the member stays disconnected', async () => {
  await ensureGitHubApp(webhookSecret)
  expect((await app.request(await githubCallbackOf(alice))).status).toBe(200)
  await database.$client`
    update github_connections set access_expires_at = now() - interval '1 minute'
    where workspace_id = ${acme} and user_id = ${alice}`
  let connection: ReturnType<typeof request> | undefined
  await database.$client.begin(async (disconnect) => {
    await disconnect`delete from github_connections where workspace_id = ${acme} and user_id = ${alice}`
    connection = request(alice, 'GET', '/api/github/connection')
    await waitFor(() => waitingOnLock(database))
  })

  expect(await connection).toMatchObject({ status: 200, body: { connection: null } })
  expect(await connectionRow()).toBeUndefined()
})

test('a refresh waiting on a reconnection in progress leaves the new connection and its tokens alone', async () => {
  await ensureGitHubApp(webhookSecret)
  expect((await app.request(await githubCallbackOf(alice))).status).toBe(200)
  await database.$client`
    update github_connections set access_expires_at = now() - interval '1 minute'
    where workspace_id = ${acme} and user_id = ${alice}`
  const reconnected = { login: 'other-account', accessToken: 'sealed-access-of-other-account' }
  let connection: ReturnType<typeof request> | undefined
  await database.$client.begin(async (reconnection) => {
    await reconnection`
      update github_connections set login = ${reconnected.login}, encrypted_access_token = ${reconnected.accessToken},
        encrypted_refresh_token = 'sealed-refresh-of-other-account', access_expires_at = now() + interval '1 hour'
      where workspace_id = ${acme} and user_id = ${alice}`
    connection = request(alice, 'GET', '/api/github/connection')
    await waitFor(() => waitingOnLock(database))
  })

  expect(await connection).toMatchObject({
    status: 200,
    body: { connection: { login: reconnected.login, state: 'connected' } },
  })
  expect(await connectionRow()).toMatchObject({
    login: reconnected.login,
    encrypted_access_token: reconnected.accessToken,
    encrypted_refresh_token: 'sealed-refresh-of-other-account',
    needs_reconnection: false,
  })
})

test('returning from GitHub while a removal is in progress stores no token once it commits, and the callback is refused', async () => {
  await ensureGitHubApp(webhookSecret)
  const dana = `member-${crypto.randomUUID()}`
  await database.$client`insert into users (id, email) values (${dana}, ${`${dana}@example.com`})`
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name) values (${acme}, ${dana}, 'member', 'Dana')`
  const callback = await githubCallbackOf(dana)
  let returned: ReturnType<typeof app.request> | undefined
  await database.$client.begin(async (removal) => {
    await removal`
      select 1 from memberships where workspace_id = ${acme} and user_id = ${dana} and removed_at is null for update`
    await removal`update memberships set removed_at = now() where workspace_id = ${acme} and user_id = ${dana}`
    returned = app.request(callback)
    await waitFor(() => waitingOnLock(database))
  })

  expect((await returned)?.status).toBe(400)
  expect(
    await database.$client`select 1 from github_connections where workspace_id = ${acme} and user_id = ${dana}`,
  ).toHaveLength(0)
})

test('a dev chat needs a granted repository and an existing base branch, and stores its working branch', async () => {
  await ensureGitHubApp(webhookSecret)
  const withGitHubCalls = async <Result>(action: () => Promise<Result>) => {
    const callsBefore = fakeGitHub.apiRequests.length
    const result = await action()
    return { result, githubCalls: fakeGitHub.apiRequests.slice(callsBefore) }
  }
  expect(await request(bob, 'GET', '/api/github/repositories')).toMatchObject({
    body: { repositories: [{ fullName: 'acme/app' }, { fullName: 'acme/docs' }] },
  })
  expect(await withGitHubCalls(() => request(bob, 'GET', '/api/github/branches?repository=acme/app'))).toMatchObject({
    result: { body: { branches: ['main', 'release'] } },
    githubCalls: [
      'GET /repos/acme/app/installation',
      'POST /app/installations/77/access_tokens',
      'GET /repos/acme/app/branches',
    ],
  })
  for (const outside of ['acme/../app', 'acme/secret', ''])
    expect(
      await withGitHubCalls(() =>
        request(bob, 'GET', `/api/github/branches?${new URLSearchParams({ repository: outside })}`),
      ),
    ).toMatchObject({
      result: { status: 400, body: { error: 'repository_not_granted' } },
      githubCalls: outside === 'acme/secret' ? ['GET /repos/acme/secret/installation'] : [],
    })
  const devChat = (repository: string, baseBranch: string) =>
    request(alice, 'POST', '/api/dev-chats', { name: 'Fix the totals', projectId: null, repository, baseBranch })
  expect(await devChat('acme/secret', 'main')).toMatchObject({
    status: 400,
    body: { error: 'repository_not_granted', message: "acme/secret is not granted to the workspace's GitHub App" },
  })
  expect(await devChat('acme/app', 'gone')).toMatchObject({
    status: 400,
    body: { error: 'branch_not_found', message: 'acme/app has no branch gone' },
  })
  const created = await devChat('acme/app', 'release')
  expect(created.status).toBe(201)
  const id = String(created.body.chatId)
  expect(await stack.chatRow(id)).toMatchObject({
    type: 'runtime',
    visibility: 'private',
    mode: 'dev',
    repository: 'acme/app',
    baseBranch: 'release',
    gitBranch: `spyria/fix-the-totals-${id.replace(/-/g, '').slice(0, 6)}`,
    ownerUserId: alice,
  })
  expect((await stack.changesOf(id))[0]).toMatchObject({
    type: 'chat.created',
    payload: { repository: 'acme/app', baseBranch: 'release' },
  })
  const publicChat = await request(alice, 'POST', '/api/dev-chats', {
    name: 'Share the totals',
    projectId: null,
    repository: 'acme/app',
    baseBranch: 'release',
    visibility: 'public',
  })
  expect(await stack.chatRow(String(publicChat.body.chatId))).toMatchObject({ mode: 'dev', visibility: 'public' })
})

test('a role refused a repository neither lists it, reads its branches, nor starts or continues a dev chat on it; only GitHub managers change it, and the change is recorded', async () => {
  await ensureGitHubApp(webhookSecret)
  await database.$client`update workspaces set repository_restrictions = null where workspace_id = ${acme}`
  const source = await newDevChat({ participants: [{ memberId: bob, roleId: 'editor' }] })
  const refusal = { workspaceId: acme, roleId: 'member', repositories: ['acme/app'], isAllowed: false }
  const setAccess = (member: typeof aliceInAcme, change: Record<string, unknown>) =>
    stack.mutate(member, 'workspace.setRepositoryAccess', change)
  const forkAs = (member: typeof aliceInAcme) =>
    stack.mutate(member, 'conversation.forkChat', {
      workspaceId: acme,
      id: `message-${crypto.randomUUID()}`,
      chatId: chatId(crypto.randomUUID()),
      sourceChatId: source.id,
      workingBranch: null,
    })
  const devChatAs = (member: string) =>
    request(member, 'POST', '/api/dev-chats', {
      name: 'Fix the totals',
      projectId: null,
      repository: 'acme/app',
      baseBranch: 'main',
    })
  const eventsBefore = (await githubEvents()).length
  expect(await setAccess(bobInAcme, refusal)).toEqual(
    failedWith('Your workspace role does not allow this: Connect GitHub'),
  )
  expect(await setAccess(aliceInAcme, { ...refusal, roleId: 'nobody' })).toEqual(
    failedWith('nobody is not a role of this workspace'),
  )
  expect(await setAccess(aliceInAcme, { ...refusal, repositories: ['acme/../app'] })).toEqual(
    failedWith("acme/../app is not granted to the workspace's GitHub App"),
  )
  expect(await setAccess(aliceInAcme, refusal)).toEqual(succeeded)
  try {
    expect(await repositoryRestrictions()).toEqual({ 'acme/app': ['member'] })
    expect(await request(bob, 'GET', '/api/github/repositories')).toMatchObject({
      body: { repositories: [{ fullName: 'acme/docs' }] },
    })
    expect(await request(alice, 'GET', '/api/github/repositories')).toMatchObject({
      body: { repositories: [{ fullName: 'acme/app' }, { fullName: 'acme/docs' }] },
    })
    const refused = {
      status: 403,
      body: { error: 'repository_not_allowed', message: 'Your role may not use acme/app' },
    }
    const callsBefore = fakeGitHub.apiRequests.length
    expect(await request(bob, 'GET', '/api/github/branches?repository=acme/app')).toMatchObject(refused)
    expect(await request(bob, 'GET', '/api/github/branches?repository=ACME/App')).toMatchObject({
      status: 403,
      body: { error: 'repository_not_allowed' },
    })
    expect(await devChatAs(bob)).toMatchObject(refused)
    expect(fakeGitHub.apiRequests.slice(callsBefore)).toEqual([])
    expect(await forkAs(bobInAcme)).toEqual(failedWith('Your role may not use acme/app'))
    expect(await request(bob, 'GET', '/api/github/branches?repository=acme/docs')).toMatchObject({ status: 200 })
    expect(await devChatAs(alice)).toMatchObject({ status: 201 })
    expect(await forkAs(aliceInAcme)).toEqual(succeeded)
  } finally {
    await setAccess(aliceInAcme, { ...refusal, isAllowed: true })
  }
  expect(await repositoryRestrictions()).toEqual({})
  expect(await devChatAs(bob)).toMatchObject({ status: 201 })
  expect(
    (await githubEvents()).slice(eventsBefore).map(({ type, actorId, payload }) => ({ type, actorId, payload })),
  ).toEqual([
    {
      type: 'github.repository_access_changed',
      actorId: alice,
      payload: { roleId: 'member', repositories: ['acme/app'], isAllowed: false },
    },
    {
      type: 'github.repository_access_changed',
      actorId: alice,
      payload: { roleId: 'member', repositories: ['acme/app'], isAllowed: true },
    },
  ])
})

test('an external guest lists, reads and starts dev chats on no repository until one is granted to their role', async () => {
  await ensureGitHubApp(webhookSecret)
  await database.$client`update workspaces set repository_restrictions = null where workspace_id = ${acme}`
  await database.$client`update memberships set role = 'external-guest' where workspace_id = ${acme} and user_id = ${bob}`
  const devChatAsBob = () =>
    request(bob, 'POST', '/api/dev-chats', {
      name: 'Fix the totals',
      projectId: null,
      repository: 'acme/app',
      baseBranch: 'main',
    })
  try {
    expect(await request(bob, 'GET', '/api/github/repositories')).toMatchObject({ body: { repositories: [] } })
    expect(await request(bob, 'GET', '/api/github/branches?repository=acme/app')).toMatchObject({
      status: 403,
      body: { error: 'repository_not_allowed' },
    })
    expect(await devChatAsBob()).toMatchObject({ status: 403, body: { error: 'repository_not_allowed' } })

    expect(
      await stack.mutate(aliceInAcme, 'workspace.setRepositoryAccess', {
        workspaceId: acme,
        roleId: 'external-guest',
        repositories: ['acme/app'],
        isAllowed: true,
      }),
    ).toEqual(succeeded)
    expect(await repositoryRestrictions()).toEqual({ 'acme/app': ['external-guest'] })
    expect(await request(bob, 'GET', '/api/github/repositories')).toMatchObject({
      body: { repositories: [{ fullName: 'acme/app' }] },
    })
    expect(await devChatAsBob()).toMatchObject({ status: 201 })
    expect(await request(alice, 'GET', '/api/github/repositories')).toMatchObject({
      body: { repositories: [{ fullName: 'acme/app' }, { fullName: 'acme/docs' }] },
    })
  } finally {
    await database.$client`update memberships set role = 'member' where workspace_id = ${acme} and user_id = ${bob}`
    await database.$client`update workspaces set repository_restrictions = null where workspace_id = ${acme}`
  }
})

test('GitHub enforces token permissions: branches need contents read; a refusal answers 422 with GitHub reason and logs one github.refused line without secrets', async () => {
  await ensureGitHubApp(webhookSecret)
  const api = createGitHubApi(fakeGitHub.urls)
  const jwt = appJwtOf(fakeGitHubAppId, fakeGitHub.appPrivateKey)
  const metadataOnly = await api.installationToken(jwt, 77, {
    repositories: ['app'],
    permissions: { metadata: 'read' },
  })
  await expect(api.branches(metadataOnly, 'acme/app')).rejects.toMatchObject({
    status: 403,
    message: 'Resource not accessible by integration (403)',
  })
  const logs = captureLogs()
  fakeGitHub.setInstallationPermissions({ metadata: 'read', pull_requests: 'write' })
  try {
    expect(await request(bob, 'GET', '/api/github/branches?repository=acme/app')).toMatchObject({
      status: 422,
      body: {
        error: 'github_refused',
        message: 'GitHub refused: The permissions requested are not granted to this installation. (422)',
      },
    })
  } finally {
    fakeGitHub.setInstallationPermissions()
    logs.restore()
  }
  const refusals = logs.events.filter(({ event }) => event === 'github.refused')
  expect(refusals).toEqual([
    {
      severity: 'WARN',
      event: 'github.refused',
      body: 'GitHub refused a request',
      attributes: {
        'workspace.id': acme,
        'http.request.method': 'POST',
        'url.path': '/app/installations/77/access_tokens',
        'http.response.status_code': 422,
        'github.message': 'The permissions requested are not granted to this installation.',
      },
    },
  ])
  expect(JSON.stringify(logs.events)).not.toMatch(/ghs_|eyJ/)
  expect(await request(bob, 'GET', '/api/github/branches?repository=acme/app')).toMatchObject({
    status: 200,
    body: { branches: ['main', 'release'] },
  })
})

test('a dev chat clones its repository with a read-only installation token kept out of the agent and the repository config, on the working branch', async () => {
  const { launches } = await stack.agentHost('repos host')
  await ensureGitHubApp(webhookSecret)
  await disconnectGitHub(alice)
  const { id } = await newDevChat()
  const replies = await promptAndWait(id, 'stub:ls stub:env')
  const { gitBranch } = (await stack.chatRow(id)) ?? {}
  const answer = replies.map(({ body }) => body).join('')
  expect(answer).toContain('files:.git,AGENTS.md,README.md,only-in-acme-app.txt,src')
  const [launch] = launches() as unknown as { repository: Record<string, unknown>; secrets: object }[]
  expect(launch?.repository).toEqual({
    url: `${fakeGitHub.urls.webUrl}/acme/app.git`,
    token: expect.stringMatching(/^ghs_/),
    base_branch: 'main',
    working_branch: String(gitBranch),
    author: { name: 'Alice', email: `${alice}@users.noreply.spyria` },
  })
  const token = String(launch?.repository.token ?? '')
  expect(fakeGitHub.installationTokens.get(token)).toMatchObject({
    repositories: ['app'],
    permissions: { contents: 'read' },
  })
  expect(fakeGitHub.gitAuthorizations).toContain(token)
  expect(JSON.stringify(launch?.secrets)).not.toContain(token)
  expect(answer).not.toContain('GIT_CONFIG')
  const frames = await stack.subscribedFrames(id)
  const workspaceFrame = frames.map((frame) => JSON.parse(frame)).find((frame) => frame.workspace)
  expect(workspaceFrame?.workspace.branch).toBe(gitBranch)
  const gitConfig = readFileSync(join(String(workspaceFrame?.workspace.cwd), '.git/config'), 'utf8')
  expect(gitConfig).not.toContain(token)
  expect(gitConfig).not.toContain('extraHeader')
  expect(gitConfig).toContain(`url = ${fakeGitHub.urls.webUrl}/acme/app.git`)
  expect(gitConfig).toContain(`name = Alice\n\temail = ${alice}@users.noreply.spyria`)
}, 30_000)

test('a fork of a dev chat works on the branch the forker chose: the original working branch with its open pull request card, a new branch built on it or on the base branch, or another branch of the repository but never the base branch, whoever forks it', async () => {
  const { launches, relay } = await stack.agentHost('fork host')
  await ensureGitHubApp(webhookSecret)
  const created = await request(alice, 'POST', '/api/dev-chats', {
    name: 'Fix totals',
    projectId: null,
    repository: 'acme/app',
    baseBranch: 'main',
  })
  const createdChatId = created.body?.chatId
  expect({ status: created.status, chatIdType: typeof createdChatId }).toEqual({ status: 201, chatIdType: 'string' })
  const source = chatId(createdChatId)
  const sourceRow = await stack.chatRow(source)
  expect(sourceRow).toMatchObject({ mode: 'dev', repository: 'acme/app', ownerUserId: alice })
  const sourceBranch = String(sourceRow?.gitBranch)
  expect(sourceBranch).toMatch(/^spyria\/fix-totals-[0-9a-f]{6}$/)
  fakeGitHub.commitToBranch('acme/app', {
    branch: sourceBranch,
    files: { 'totals.ts': 'export const total = 2\n' },
    message: 'Fix totals',
  })
  expect(
    await stack.mutate(aliceInAcme, 'conversation.inviteMember', {
      workspaceId: acme,
      chatId: source,
      memberId: bob,
      roleId: 'reader',
    }),
  ).toEqual(succeeded)
  const card = {
    type: 'pull_request',
    repository: 'acme/app',
    number: 7,
    url: 'https://github.com/acme/app/pull/7',
    title: 'Fix totals',
    state: 'open',
    headSha: 'a'.repeat(40),
    commits: 1,
    checks: {},
    review: null,
    comments: [],
  }
  await database.$client`
    insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, step, created_at)
    values (${acme}, ${source}, ${`message-${crypto.randomUUID()}`}, 1, 'step', ${alice}, 'pull_request',
      ${JSON.stringify(card)}::jsonb, now())`
  const forkingOf = (workingBranch: string | null, startBranch: string | null = null) => ({
    workspaceId: acme,
    id: `message-${crypto.randomUUID()}`,
    chatId: chatId(crypto.randomUUID()),
    sourceChatId: source,
    workingBranch,
    startBranch,
  })
  const forkAs = async (
    member: typeof aliceInAcme,
    workingBranch: string | null,
    startBranch: string | null = null,
  ) => {
    const forking = forkingOf(workingBranch, startBranch)
    const forked = forking.chatId
    expect(await stack.mutate(member, 'conversation.forkChat', forking)).toEqual(succeeded)
    await stack.mutate(member, 'conversation.updateChatRouting', {
      workspaceId: acme,
      chatId: forked,
      runsOn: 'runtime',
    })
    const promptId = await stack.prompt(forked, 'stub:ls', member)
    await stack.answered(promptId)
    await waitFor(async () => (await stack.turnOf(forked)) === null, 15_000)
    const launch = (launches() as unknown as { repository: Record<string, unknown> }[]).at(-1)
    const cards = (await database.$client`select step from messages where chat_id = ${forked} and kind = 'step'`).map(
      ({ step }) => step,
    )
    const answer = (await stack.repliesTo(promptId)).map(({ body }) => body).join('')
    const sent = relay.prompts.at(-1)
    return { row: await stack.chatRow(forked), repository: launch?.repository, cards, answer, sent }
  }

  await addLlmKey(bob, 'Mistral')
  const bobs = await forkAs(bobInAcme, sourceBranch)
  expect(bobs.row).toMatchObject({
    mode: 'dev',
    repository: 'acme/app',
    baseBranch: 'main',
    gitBranch: sourceBranch,
    ownerUserId: bob,
  })
  expect(bobs.repository).toMatchObject({ working_branch: sourceBranch, start_branch: sourceBranch })
  expect(bobs.answer).toContain('totals.ts')
  expect(bobs.sent).toContain('Conversation so far, from the AI chat Fix totals:')
  expect(bobs.cards).toEqual([card])

  const alices = await forkAs(aliceInAcme, null)
  expect(alices.row).toMatchObject({ mode: 'dev', repository: 'acme/app', baseBranch: 'main', ownerUserId: alice })
  expect(alices.row?.gitBranch).toMatch(/^spyria\/fix-totals-fork-[0-9a-f]{6}$/)
  expect(alices.repository).toMatchObject({
    base_branch: 'main',
    working_branch: alices.row?.gitBranch,
    start_branch: sourceBranch,
  })
  expect(alices.answer).toContain('totals.ts')
  expect(alices.sent).toContain('Conversation so far, from the AI chat Fix totals:')
  expect(alices.cards).toEqual([])

  const onRelease = await forkAs(aliceInAcme, 'release')
  expect(onRelease.row).toMatchObject({ mode: 'dev', repository: 'acme/app', baseBranch: 'main', gitBranch: 'release' })
  expect(onRelease.repository).toMatchObject({ base_branch: 'main', working_branch: 'release' })
  expect(onRelease.answer).not.toContain('totals.ts')
  expect(onRelease.cards).toEqual([])

  const fromBase = await forkAs(aliceInAcme, null, 'main')
  expect(fromBase.row).toMatchObject({ mode: 'dev', repository: 'acme/app', baseBranch: 'main', startBranch: 'main' })
  expect(fromBase.row?.gitBranch).toMatch(/^spyria\/fix-totals-fork-[0-9a-f]{6}$/)
  expect(fromBase.repository).toMatchObject({
    base_branch: 'main',
    working_branch: fromBase.row?.gitBranch,
    start_branch: 'main',
  })
  expect(fromBase.answer).not.toContain('totals.ts')
  expect(fromBase.cards).toEqual([])

  expect(await stack.mutate(aliceInAcme, 'conversation.forkChat', forkingOf('main'))).toEqual(
    failedWith('main is the base branch of this chat: choose another branch for the fork'),
  )
  expect(await stack.mutate(aliceInAcme, 'conversation.forkChat', forkingOf('release', 'main'))).toEqual(
    failedWith('A fork either works on a branch or starts a new branch from one, not both'),
  )
}, 90_000)
