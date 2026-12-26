import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatFileDownloadsPath } from '@spyria/conversation/server'
import type { ChatId } from '@spyria/kernel'
import { fakeGitHubLogin, fakeGitHubUserId } from './testing/fake-github.ts'
import { gitIn, startGitHubStack } from './testing/github-stack.ts'
import { acme, addLlmKey, alice, bob, bobInAcme, lee, sessionTokenOf, waitFor } from './testing/testing.ts'

setDefaultTimeout(60_000)
const {
  stack,
  fakeGitHub,
  request,
  configureGitHubApp,
  connectGitHub,
  disconnectGitHub,
  newDevChat: newGitHubDevChat,
  promptAndWait,
  runtimeWorkspaceOf,
} = await startGitHubStack({ routing: true })
const { database } = stack
const ownerOnly = 'Only Alice can update the branch in this chat'

const gitAction = (userId: string, chat: ChatId, action: string) =>
  request(userId, 'POST', `/api/chats/${chat}/git/${action}`)
const statusOf = async (userId: string, chat: ChatId) =>
  (await request(userId, 'GET', `/api/chats/${chat}/workspace/status?path=`)).body
await configureGitHubApp('whsec-git-actions-0123')

const baseBranchOf = (name: string) => {
  const branch = `e2e-base-${name}`
  fakeGitHub.commitToBranch('acme/app', {
    branch,
    files: { [`docs/${name}.md`]: `${name}\n` },
    message: `Start ${name}`,
  })
  return branch
}
const newDevChat = (baseBranch: string, participants: { memberId: string; roleId: string }[] = []) =>
  newGitHubDevChat({ baseBranch, participants })
const agentCommit = (workspace: string, total: number) => {
  writeFileSync(join(workspace, 'src/app.ts'), `export const total = ${total}\n`)
  gitIn(workspace, 'commit', '-qam', `Set the total to ${total}`)
}

test('only the owner updates from base; prompters and editors are refused, as are the actions it no longer offers; the merge author comes from GitHub, else Spyria, and the status counts the agent’s pushes', async () => {
  await stack.agentHost('Git roles host', { routesModelCalls: true })
  await disconnectGitHub(alice)
  const baseBranch = baseBranchOf('roles')
  const { id, branch } = await newDevChat(baseBranch, [
    { memberId: bob, roleId: 'prompter' },
    { memberId: lee, roleId: 'editor' },
  ])
  const { workspace } = await runtimeWorkspaceOf(id)
  agentCommit(workspace, 2)
  fakeGitHub.commitToBranch('acme/app', { branch: baseBranch, files: { 'docs/next.md': 'next\n' }, message: 'Next' })
  for (const guest of [bob, lee])
    expect(await gitAction(guest, id, 'update')).toEqual({ status: 403, body: { isRefused: true, text: ownerOnly } })
  expect(gitIn(workspace, 'log', '-1', '--format=%s')).toBe('Set the total to 2\n')
  for (const action of ['commit', 'push']) expect((await gitAction(alice, id, action)).status).toBe(400)

  expect(await gitAction(alice, id, 'update')).toEqual({
    status: 200,
    body: { isRefused: false, text: `Merged ${baseBranch}` },
  })
  expect(gitIn(workspace, 'log', '-1', '--format=%an|%ae')).toBe(`Alice|${alice}@users.noreply.spyria\n`)

  await connectGitHub(alice)
  stack.setFakeLlmScript({ steps: [{ tool: 'push_branch', arguments: {} }], text: 'Pushed.' })
  await promptAndWait(id, 'Push the branch')
  expect(fakeGitHub.branchHeadOf('acme/app', branch)).toBe(gitIn(workspace, 'rev-parse', 'HEAD').trim())
  expect(await statusOf(bob, id)).toMatchObject({ isLive: true, aheadOfBase: 2, aheadOfPushed: 0, uncommitted: 0 })
  writeFileSync(join(workspace, 'notes.md'), 'notes\n')
  expect(await statusOf(lee, id)).toMatchObject({ uncommitted: 1 })
  agentCommit(workspace, 3)
  const status = await statusOf(bob, id)
  expect(status).toMatchObject({
    isLive: true,
    aheadOfBase: 3,
    behindBase: 0,
    aheadOfPushed: 1,
    behindPushed: 0,
    uncommitted: 1,
  })
  expect(Date.now() - Date.parse(status.pushedAt)).toBeLessThan(60_000)
})

test('the agent commits as the owner’s GitHub account, set when the runtime starts and read once per member; no token reaches the repository config', async () => {
  await stack.agentHost('Git author host')
  await connectGitHub(alice)
  const githubAuthor = `${fakeGitHubLogin}|${fakeGitHubUserId}+${fakeGitHubLogin}@users.noreply.github.com`
  const agentCommitAuthorIn = (workspace: string) => {
    writeFileSync(join(workspace, 'src/app.ts'), 'export const total = 5\n')
    const commit = Bun.spawnSync(['git', 'commit', '-qam', 'Set the total to 5'], { cwd: workspace })
    expect(commit.stderr.toString()).toBe('')
    expect(commit.exitCode).toBe(0)
    return Bun.spawnSync(['git', 'log', '-1', '--format=%an|%ae|%cn|%ce'], { cwd: workspace }).stdout.toString()
  }
  const first = await runtimeWorkspaceOf((await newDevChat(baseBranchOf('author-first'))).id)
  expect(agentCommitAuthorIn(first.workspace)).toBe(`${githubAuthor}|${githubAuthor}\n`)
  expect(readFileSync(join(first.workspace, '.git/config'), 'utf8')).not.toContain('extraHeader')

  const userReadsBefore = fakeGitHub.apiRequests.filter((call) => call === 'GET /user').length
  const second = await newDevChat(baseBranchOf('author-second'))
  const { workspace } = await runtimeWorkspaceOf(second.id)
  expect(agentCommitAuthorIn(workspace)).toBe(`${githubAuthor}|${githubAuthor}\n`)
  expect((await gitAction(alice, second.id, 'update')).status).toBe(200)
  expect(fakeGitHub.apiRequests.filter((call) => call === 'GET /user').length).toBe(userReadsBefore)
})

test('update from base is refused while an agent turn runs and while the runtime sleeps', async () => {
  const { host, relay } = await stack.agentHost('Git busy host')
  const { id } = await newDevChat(baseBranchOf('busy'))
  const { promptId, workspace } = await runtimeWorkspaceOf(id)
  writeFileSync(join(workspace, 'src/app.ts'), 'export const total = 2\n')
  await database.$client`update chats set agent_turn_message_id = ${promptId} where id = ${id}`
  expect(await gitAction(alice, id, 'update')).toEqual({
    status: 403,
    body: { isRefused: true, text: 'The agent is working: wait for its turn to end' },
  })
  await database.$client`update chats set agent_turn_message_id = null where id = ${id}`

  const runtime = await stack.runtimeOf(id)
  const container = host.containers.get(String(runtime.id))
  if (container) {
    container.running = false
    relay.containerAgent.stopped(container)
  }
  await database.$client`update runtimes set state = 'stopped', state_changed_at = now() where chat_id = ${id}`
  expect(await gitAction(alice, id, 'update')).toEqual({
    status: 403,
    body: { isRefused: true, text: 'The runtime is asleep: wake it first' },
  })
  expect(gitIn(workspace, 'status', '--porcelain')).toBe(' M src/app.ts\n')
  expect((await stack.runtimeOf(id)).state).toBe('stopped')
})

test('update from base merges the base’s new commit from a thin bundle of the base only; no token reaches spyria-agent or the runtime', async () => {
  const { relay } = await stack.agentHost('Git update host')
  await connectGitHub(alice)
  const baseBranch = baseBranchOf('merge')
  const { id, branch } = await newDevChat(baseBranch)
  const { workspace } = await runtimeWorkspaceOf(id)
  agentCommit(workspace, 2)
  const previousBase = fakeGitHub.branchHeadOf('acme/app', baseBranch)
  expect(await statusOf(alice, id)).toMatchObject({ baseHead: previousBase, aheadOfBase: 1, behindBase: 0 })
  const newBase = fakeGitHub.commitToBranch('acme/app', {
    branch: baseBranch,
    files: { 'docs/from-base.md': 'from base\n' },
    message: 'Add the base docs',
  })
  const requestsBefore = relay.requests.length
  const issuedBefore = new Set(fakeGitHub.installationTokens.keys())

  expect(await gitAction(alice, id, 'update')).toEqual({
    status: 200,
    body: { isRefused: false, text: `Merged ${baseBranch}` },
  })
  const agentCommitSha = gitIn(workspace, 'rev-parse', 'HEAD~1').trim()
  expect(gitIn(workspace, 'log', '-1', '--format=%s|%an|%P')).toBe(
    `Merge branch '${baseBranch}' into ${branch}|alice-martin|${agentCommitSha} ${newBase}\n`,
  )
  expect(readFileSync(join(workspace, 'docs/from-base.md'), 'utf8')).toBe('from base\n')

  const updateRequests = relay.requests.slice(requestsBefore)
  const [merge] = updateRequests.filter(({ path }) => path === '/api/workspace/merge')
  const { bundle, head, base } = JSON.parse(String(merge?.body))
  expect([head, base]).toEqual([newBase, baseBranch])
  const bundleFile = join(tmpdir(), `spyria-git-actions-${crypto.randomUUID()}.bundle`)
  writeFileSync(bundleFile, Buffer.from(bundle, 'base64'))
  expect(Bun.spawnSync(['git', 'bundle', 'list-heads', bundleFile]).stdout.toString()).toBe(
    `${newBase} refs/heads/${baseBranch}\n`,
  )
  const verified = Bun.spawnSync(['git', 'bundle', 'verify', bundleFile], { cwd: workspace })
  expect(`${verified.stdout}${verified.stderr}`).toContain(previousBase)
  const updateTokens = [...fakeGitHub.installationTokens.keys()].filter((token) => !issuedBefore.has(token))
  expect(updateTokens).toHaveLength(1)
  expect(fakeGitHub.installationTokens.get(updateTokens[0] ?? '')).toMatchObject({
    repositories: ['app'],
    permissions: { contents: 'read' },
  })
  const sentToRuntime = JSON.stringify(updateRequests)
  for (const token of [...fakeGitHub.installationTokens.keys(), ...fakeGitHub.userTokens()])
    expect(sentToRuntime).not.toContain(token)
  for (const token of fakeGitHub.installationTokens.keys())
    expect(readFileSync(join(workspace, '.git/config'), 'utf8')).not.toContain(token)

  expect((await gitAction(alice, id, 'update')).body).toEqual({
    isRefused: false,
    text: `Already up to date with ${baseBranch}`,
  })
})

test('the agent fetches a branch into origin/<branch> from a thin bundle of that branch only, with no token reaching the runtime; a missing branch is named', async () => {
  const { relay } = await stack.agentHost('Git fetch host', { routesModelCalls: true })
  const baseBranch = baseBranchOf('fetch')
  const { id } = await newDevChat(baseBranch)
  const { workspace } = await runtimeWorkspaceOf(id)
  agentCommit(workspace, 2)
  const baseHead = fakeGitHub.branchHeadOf('acme/app', baseBranch)
  const feature = `e2e-feature-${crypto.randomUUID().slice(0, 8)}`
  const featureHead = fakeGitHub.commitToBranch('acme/app', {
    branch: feature,
    from: baseBranch,
    files: { 'docs/feature.md': 'feature\n' },
    message: 'Add the feature docs',
  })
  const requestsBefore = relay.requests.length
  const issuedBefore = new Set(fakeGitHub.installationTokens.keys())
  stack.setFakeLlmScript({
    steps: [
      { tool: 'fetch_branch', arguments: { branch: `origin/${feature}` } },
      { tool: 'fetch_branch', arguments: { branch: 'e2e-missing' } },
    ],
    text: 'Fetched.',
  })
  const promptId = await stack.prompt(id, 'Fetch the feature branch')
  await stack.answered(promptId)
  await waitFor(async () => (await stack.turnOf(id)) === null, 20_000)
  const toolResults = (await stack.repliesTo(promptId, ['step'])).flatMap(({ step }) => {
    const toolStep = step as { type?: string; result?: string } | undefined
    return toolStep?.type === 'tool' ? [toolStep.result] : []
  })
  expect(toolResults).toEqual([
    `Fetched ${feature} at ${featureHead.slice(0, 7)} into origin/${feature}`,
    'There is no branch e2e-missing on GitHub',
  ])

  const fetchRequests = relay.requests.slice(requestsBefore)
  const [fetched, ...otherFetches] = fetchRequests.filter(({ path }) => path === '/api/workspace/fetch')
  expect(otherFetches).toEqual([])
  const { bundle, head } = JSON.parse(String(fetched?.body))
  expect(head).toBe(featureHead)
  const bundleFile = join(tmpdir(), `spyria-git-fetch-${crypto.randomUUID()}.bundle`)
  writeFileSync(bundleFile, Buffer.from(bundle, 'base64'))
  expect(Bun.spawnSync(['git', 'bundle', 'list-heads', bundleFile]).stdout.toString()).toBe(
    `${featureHead} refs/heads/${feature}\n`,
  )
  const verified = Bun.spawnSync(['git', 'bundle', 'verify', bundleFile], { cwd: workspace })
  expect(`${verified.stdout}${verified.stderr}`).toContain(baseHead)
  const fetchTokens = [...fakeGitHub.installationTokens.keys()].filter((token) => !issuedBefore.has(token))
  expect(fetchTokens.map((token) => fakeGitHub.installationTokens.get(token))).toEqual([
    expect.objectContaining({ repositories: ['app'], permissions: { contents: 'read', metadata: 'read' } }),
    expect.objectContaining({ repositories: ['app'], permissions: { contents: 'read', metadata: 'read' } }),
  ])
  const sentToRuntime = JSON.stringify(fetchRequests)
  for (const token of [...fakeGitHub.installationTokens.keys(), ...fakeGitHub.userTokens()])
    expect(sentToRuntime).not.toContain(token)
  expect([
    ...(await database.$client`select tool, read_only, status from tool_calls where chat_id = ${id} order by called_at`),
  ]).toEqual([
    { tool: 'fetch_branch', read_only: true, status: 'succeeded' },
    { tool: 'fetch_branch', read_only: true, status: 'refused' },
  ])
})

test("the agent copies the files of another granted repository into the runtime and refreshes them, with a read-only token for that repository alone that never reaches the runtime; a repository the App was not granted, or the prompter's role may not use, is refused", async () => {
  const { relay } = await stack.agentHost('Repository read host', { routesModelCalls: true })
  const { id } = await newDevChat(baseBranchOf('repository-read'))
  const { workspace } = await runtimeWorkspaceOf(id)
  const docsCopy = `${workspace}-repositories/acme/docs`
  const branch = `e2e-base-read-${crypto.randomUUID().slice(0, 8)}`
  const firstHead = fakeGitHub.commitToBranch('acme/docs', {
    branch,
    files: { 'guides/start.md': 'first\n' },
    message: 'Write the start guide',
  })
  const requestsBefore = relay.requests.length
  const issuedBefore = new Set(fakeGitHub.installationTokens.keys())
  const toolResultsOf = async (promptId: string) =>
    (await stack.repliesTo(promptId, ['step'])).flatMap(({ step }) => {
      const toolStep = step as { type?: string; result?: string } | undefined
      return toolStep?.type === 'tool' ? [toolStep.result] : []
    })
  const readOnce = async (steps: { tool: string; arguments: Record<string, unknown> }[]) => {
    stack.setFakeLlmScript({ steps, text: 'Read.' })
    const promptId = await stack.prompt(id, 'Read the docs repository')
    await stack.answered(promptId)
    await waitFor(async () => (await stack.turnOf(id)) === null, 20_000)
    return toolResultsOf(promptId)
  }

  expect(
    await readOnce([
      { tool: 'read_repository', arguments: { repository: 'acme/docs' } },
      { tool: 'read_repository', arguments: { repository: 'acme/docs', branch, path: 'guides' } },
      { tool: 'read_repository', arguments: { repository: 'acme/secret' } },
    ]),
  ).toEqual([
    `Copied acme/docs at main (${fakeGitHub.branchHeadOf('acme/docs', 'main').slice(0, 7)}) into ${docsCopy}, without its history`,
    `Copied guides of acme/docs at ${branch} (${firstHead.slice(0, 7)}) into ${docsCopy}/guides, without its history`,
    "acme/secret is not granted to the workspace's GitHub App",
  ])
  expect(readFileSync(join(docsCopy, 'README.md'), 'utf8')).toBe('# acme docs\n')
  expect(readFileSync(join(docsCopy, 'guides/start.md'), 'utf8')).toBe('first\n')
  expect(existsSync(join(docsCopy, '.git'))).toBe(false)

  const secondHead = fakeGitHub.commitToBranch('acme/docs', {
    branch,
    files: { 'guides/start.md': 'second\n' },
    message: 'Rewrite the start guide',
  })
  expect(
    await readOnce([{ tool: 'read_repository', arguments: { repository: 'acme/docs', branch, path: 'guides' } }]),
  ).toEqual([
    `Copied guides of acme/docs at ${branch} (${secondHead.slice(0, 7)}) into ${docsCopy}/guides, without its history`,
  ])
  expect(readFileSync(join(docsCopy, 'guides/start.md'), 'utf8')).toBe('second\n')
  expect(readFileSync(join(docsCopy, 'README.md'), 'utf8')).toBe('# acme docs\n')

  await database.$client`
    update workspaces set repository_restrictions = '{"acme/docs": ["admin"]}'::jsonb where workspace_id = ${acme}`
  try {
    expect(await readOnce([{ tool: 'read_repository', arguments: { repository: 'acme/docs' } }])).toEqual([
      'The role of the member who prompted may not use acme/docs',
    ])
  } finally {
    await database.$client`update workspaces set repository_restrictions = null where workspace_id = ${acme}`
  }

  const readTokens = [...fakeGitHub.installationTokens.keys()].filter((token) => !issuedBefore.has(token))
  expect(readTokens.map((token) => fakeGitHub.installationTokens.get(token))).toEqual(
    Array.from({ length: 3 }, () =>
      expect.objectContaining({ repositories: ['docs'], permissions: { contents: 'read', metadata: 'read' } }),
    ),
  )
  const sentToRuntime = JSON.stringify(relay.requests.slice(requestsBefore))
  for (const token of [...fakeGitHub.installationTokens.keys(), ...fakeGitHub.userTokens()])
    expect(sentToRuntime).not.toContain(token)
  expect([
    ...(await database.$client`select tool, read_only, status from tool_calls where chat_id = ${id} order by called_at`),
  ]).toEqual([
    { tool: 'read_repository', read_only: true, status: 'succeeded' },
    { tool: 'read_repository', read_only: true, status: 'succeeded' },
    { tool: 'read_repository', read_only: true, status: 'refused' },
    { tool: 'read_repository', read_only: true, status: 'succeeded' },
    { tool: 'read_repository', read_only: true, status: 'refused' },
  ])
})

test("once an admin revokes a role's access to the chat's repository, its members' prompts are refused at turn time and they can no longer read, download or wake the workspace, read the pull request commits or update the branch, while access given back lets them prompt and read again", async () => {
  const { relay } = await stack.agentHost('Revoked repository host', { routesModelCalls: true })
  await addLlmKey(bob, 'Mistral')
  const { id } = await newDevChat(baseBranchOf('revoked'), [{ memberId: bob, roleId: 'prompter' }])
  await runtimeWorkspaceOf(id)
  const restrictTo = (roleIds: string[]) =>
    database.$client`
      update workspaces set repository_restrictions = ${JSON.stringify({ 'acme/app': roleIds })}::jsonb
      where workspace_id = ${acme}`
  const workspaceStatus = (userId: string) => request(userId, 'GET', `/api/chats/${id}/workspace/status?path=`)
  const refused = { status: 403, body: { error: 'repository_not_allowed', message: 'Your role may not use acme/app' } }
  const bobBearer = async () => ({ authorization: `Bearer ${await sessionTokenOf(database, acme, bob)}` })
  const media = async () => stack.app.request(`/api/chats/${id}/media?path=out.png`, { headers: await bobBearer() })
  const download = async () =>
    stack.app.request(chatFileDownloadsPath, {
      method: 'POST',
      body: new URLSearchParams({ chatId: id, path: 'src', session: await sessionTokenOf(database, acme, bob) }),
    })

  await restrictTo(['member'])
  try {
    const promptId = await stack.prompt(id, 'Read the totals', bobInAcme)
    await stack.answered(promptId)
    expect(await stack.repliesTo(promptId, ['kind', 'body'])).toEqual([
      { kind: 'notice', body: 'Bob can no longer prompt in this chat' },
    ])
    expect(await stack.turnOf(id)).toBeNull()
    expect(await workspaceStatus(bob)).toMatchObject(refused)
    expect(await request(bob, 'GET', `/api/chats/${id}/pull-requests/1/commits`)).toMatchObject(refused)
    expect(await request(bob, 'POST', `/api/chats/${id}/workspace/wake`)).toMatchObject(refused)
    const mediaRefused = await media()
    expect({ status: mediaRefused.status, body: await mediaRefused.json() }).toMatchObject(refused)
    const downloadRefused = await download()
    expect({ status: downloadRefused.status, text: await downloadRefused.text() }).toEqual({
      status: 403,
      text: 'Your role may not use acme/app',
    })
    expect(await workspaceStatus(alice)).toMatchObject({ status: 200 })

    await restrictTo(['admin'])
    expect(await gitAction(alice, id, 'update')).toEqual({
      status: 403,
      body: { isRefused: true, text: 'Your role may not use acme/app' },
    })
    expect(await workspaceStatus(alice)).toMatchObject(refused)
  } finally {
    await database.$client`update workspaces set repository_restrictions = null where workspace_id = ${acme}`
  }
  expect(await workspaceStatus(bob)).toMatchObject({ status: 200 })
  expect(await workspaceStatus(alice)).toMatchObject({ status: 200 })
  const promptsBefore = relay.prompts.length
  const againId = await stack.prompt(id, 'stub:ls', bobInAcme)
  await stack.answered(againId)
  expect(await stack.repliesTo(againId, ['kind', 'body'])).not.toContainEqual({
    kind: 'notice',
    body: 'Bob can no longer prompt in this chat',
  })
  expect(relay.prompts.length).toBeGreaterThan(promptsBefore)
})
