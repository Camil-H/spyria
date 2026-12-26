import { expect, setDefaultTimeout, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ChatId } from '@spyria/kernel'
import { fakeGitHubAppId } from './testing/fake-github.ts'
import { gitIn, startGitHubStack } from './testing/github-stack.ts'
import { acme, alice, bob, bobInAcme, lee, rpcOf, runtimeTurn, succeeded, textOf, waitFor } from './testing/testing.ts'

setDefaultTimeout(40_000)
const {
  stack,
  fakeGitHub,
  request,
  configureGitHubApp,
  connectGitHub,
  disconnectGitHub,
  newDevChat,
  promptAndWait,
  runtimeWorkspaceOf,
} = await startGitHubStack({ routing: true })
const { app, database } = stack
const webhookSecret = 'whsec-pull-requests-0123'
const githubReadTools = [
  'fetch_branch',
  'read_repository',
  'read_review_threads',
  'read_checks',
  'list_issues',
  'read_issue',
]
const allGitHubTools = ['push_branch', 'open_pull_request', 'update_pull_request', 'start_branch', ...githubReadTools]

const toolResultsOf = (replies: { step?: unknown }[]) =>
  replies.flatMap(({ step }) => {
    const toolStep = step as { type?: string; name?: string; result?: string } | undefined
    return toolStep?.type === 'tool' ? [{ name: toolStep.name, result: toolStep.result }] : []
  })
const agentCalls = async (chat: ChatId, tool: string, input: Record<string, unknown> = {}) => {
  stack.setFakeLlmScript({ steps: [{ tool, arguments: input }], text: 'Done.' })
  return String(toolResultsOf(await promptAndWait(chat, `Use ${tool}`))[0]?.result)
}
const githubToolsOf = async (userId: string, chat: ChatId) =>
  (await request(userId, 'GET', `/api/chats/${chat}/github-tools`)).body.tools
const setMemberGitHubLevel = async (level: string | null) =>
  expect(
    await request(alice, 'POST', '/api/workspace-connections/github/access', {
      roleId: 'member',
      level,
      toolChanges: {},
    }),
  ).toMatchObject({ status: 200 })
const signatureOf = (body: string, secret = webhookSecret) =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
const sendWebhook = async (
  event: string,
  payload: object,
  {
    delivery = crypto.randomUUID() as string,
    secret = webhookSecret,
    appIdHeader = { 'x-github-hook-installation-target-id': fakeGitHubAppId },
  }: { delivery?: string; secret?: string; appIdHeader?: Record<string, string> } = {},
) => {
  const body = JSON.stringify(payload)
  const response = await app.request('/api/github/webhooks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': delivery,
      ...appIdHeader,
      'x-hub-signature-256': signatureOf(body, secret),
    },
    body,
  })
  return { status: response.status, body: await response.json() }
}
const cardOf = async (chat: ChatId) =>
  (
    await database.$client`
      select author_id, kind, step from messages where chat_id = ${chat} and step->>'type' = 'pull_request'`
  )[0]
const toolCallRows = async (chat: ChatId) => [
  ...(await database.$client`select prompter_id, owner_id, server, tool, read_only, decision, status from tool_calls where chat_id = ${chat}`),
]

await configureGitHubApp(webhookSecret)

const committedWorkspace = async (id: ChatId) => {
  const { workspace } = await runtimeWorkspaceOf(id)
  writeFileSync(join(workspace, 'src/app.ts'), 'export const total = 2\n')
  gitIn(workspace, 'commit', '-qam', 'Fix the totals')
  return workspace
}
type AgentHost = Awaited<ReturnType<typeof stack.agentHost>>['host']
const guestTurnOn = async (host: AgentHost, branch: string) => {
  const guest = await runtimeTurn(host, bob)
  await database.$client`
    update chats set repository = 'acme/app', base_branch = 'main', git_branch = ${branch} where id = ${guest.chatId}`
  return guest
}
const guestToolCall = async (host: AgentHost, token: string, name: string, input: object) => {
  const answer = await host.modelCall({
    path: '/mcp/github',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: rpcOf('tools/call', { name, arguments: input }),
  })
  const { result } = JSON.parse(answer.body)
  return { isError: result.isError, text: textOf(result) }
}
const pullRequestNumberIn = (text: string) => Number(/#(\d+)/.exec(text)?.[1])
const fakePullRequestOf = (authorToken: string, number: number) =>
  fakeGitHub.pullRequests.find((known) => known.authorToken === authorToken && known.number === number)

test('the agent pushes and opens a pull request with the prompter’s own GitHub token passed only to git, and the GitHub tools a member sees follow their access: a member with Read gets the read tools, a reader none', async () => {
  for (const member of [alice, bob]) await disconnectGitHub(member)
  fakeGitHub.pullRequests.splice(0)
  const { relay, launches } = await stack.agentHost('Pull request host', { routesModelCalls: true })
  const { id, branch } = await newDevChat({
    participants: [
      { memberId: bob, roleId: 'prompter' },
      { memberId: lee, roleId: 'reader' },
    ],
  })
  const workspace = await committedWorkspace(id)

  const aliceToken = await connectGitHub(alice)
  expect(await githubToolsOf(alice, id)).toEqual(allGitHubTools)
  expect(await githubToolsOf(lee, id)).toEqual([])
  try {
    await setMemberGitHubLevel('read')
    expect(await githubToolsOf(bob, id)).toEqual(githubReadTools)
  } finally {
    await setMemberGitHubLevel(null)
  }
  expect(await githubToolsOf(bob, id)).toEqual(allGitHubTools)
  expect(fakeGitHub.commitSubjectsOf('acme/app', branch)).toEqual([])

  expect(await agentCalls(id, 'push_branch')).toBe(`Pushed ${branch}`)
  expect(fakeGitHub.commitSubjectsOf('acme/app', branch)).toEqual(['Fix the totals'])
  expect([
    ...(await database.$client`select actor, on_behalf_of as "onBehalfOf", payload->>'branch' as branch from events where chat_id = ${id} and type = 'branch.pushed'`),
  ]).toEqual([{ actor: id, onBehalfOf: alice, branch }])
  expect(await cardOf(id)).toBeUndefined()
  expect(await agentCalls(id, 'open_pull_request', { title: 'Fix the totals', body: 'Totals now add up.' })).toBe(
    `Opened pull request #1: ${fakeGitHub.urls.webUrl}/acme/app/pull/1`,
  )
  expect(fakeGitHub.pullRequests).toEqual([
    {
      repository: 'acme/app',
      number: 1,
      title: 'Fix the totals',
      body: 'Totals now add up.',
      head: branch,
      base: 'main',
      authorToken: aliceToken,
    },
  ])
  expect(await cardOf(id)).toEqual({
    author_id: alice,
    kind: 'step',
    step: {
      type: 'pull_request',
      repository: 'acme/app',
      number: 1,
      url: `${fakeGitHub.urls.webUrl}/acme/app/pull/1`,
      title: 'Fix the totals',
      state: 'open',
      headSha: fakeGitHub.branchHeadOf('acme/app', branch),
      commits: 1,
      checks: {},
      review: null,
      comments: [],
      changes: { files: 1, additions: 1, deletions: 1 },
      headBranch: branch,
    },
  })
  const [posted] = await database.$client`
    select actor, payload from events where chat_id = ${id} and type = 'message.posted' and payload->>'kind' = 'step' and payload->'step'->>'type' = 'pull_request'`
  expect(posted).toMatchObject({ actor: id, payload: { step: { type: 'pull_request', number: 1 } } })

  writeFileSync(join(workspace, 'src/app.ts'), 'export const total = 3\n')
  gitIn(workspace, 'commit', '-qam', 'Address the review')
  expect(await agentCalls(id, 'open_pull_request', { title: 'Fix the totals' })).toBe(
    `Pushed ${branch} to pull request #1 (2 commits): ${fakeGitHub.urls.webUrl}/acme/app/pull/1`,
  )
  expect(fakeGitHub.pullRequests).toHaveLength(1)
  expect((await cardOf(id))?.step.commits).toBe(2)
  const [changed] = await database.$client`
    select actor, payload from events where chat_id = ${id} and type = 'message.step_changed' and payload->'step'->>'type' = 'pull_request'`
  expect(changed).toMatchObject({ actor: id, payload: { step: { commits: 2 } } })

  expect(relay.requests.some(({ path }) => path === '/api/workspace/bundle')).toBe(true)
  expect(JSON.stringify(relay.requests)).not.toContain(aliceToken)
  expect(readFileSync(join(workspace, '.git/config'), 'utf8')).not.toContain(aliceToken)
  expect(
    launches()
      .find((launch) => !launch.parent_conversation_id)
      ?.agent.acp_command.join(' '),
  ).toContain('/mcp/github')
})

test("a prompter whose role loses access to the chat's repository during their turn is offered no GitHub tools and is refused the one the agent calls, until access is given back", async () => {
  const { host } = await stack.agentHost('Revoked repository tools host', { routesModelCalls: true })
  await connectGitHub(bob)
  const guest = await guestTurnOn(host, 'spyria/revoked-repository')
  const turnChat = guest.chatId as ChatId
  expect(await githubToolsOf(bob, turnChat)).toEqual(allGitHubTools)
  await database.$client`
    update workspaces set repository_restrictions = '{"acme/app": ["member"]}'::jsonb where workspace_id = ${acme}`
  try {
    expect(await githubToolsOf(bob, turnChat)).toEqual([])
    expect(await guestToolCall(host, guest.token, 'fetch_branch', { branch: 'main' })).toEqual({
      isError: true,
      text: "Bob's access to GitHub does not include fetch_branch in this chat",
    })
  } finally {
    await database.$client`update workspaces set repository_restrictions = null where workspace_id = ${acme}`
  }
  expect(await githubToolsOf(bob, turnChat)).toEqual(allGitHubTools)
  expect(
    (await toolCallRows(turnChat)).map(({ prompter_id, tool, status }) => ({ prompter_id, tool, status })),
  ).toEqual([{ prompter_id: bob, tool: 'fetch_branch', status: 'refused' }])
  await disconnectGitHub(bob)
})

test('the server pushes the runtime’s bundle itself: a hostile git config in the runtime neither redirects the push nor sees the owner’s token', async () => {
  const { relay } = await stack.agentHost('Hostile config host', { routesModelCalls: true })
  const { id, branch } = await newDevChat()
  const workspace = await committedWorkspace(id)
  const aliceToken = await connectGitHub(alice)
  const hostileRequests: string[] = []
  const hostile = Bun.serve({
    port: 0,
    fetch: (request) => {
      hostileRequests.push(`${request.method} ${request.url} ${request.headers.get('authorization')}`)
      return new Response('Not found', { status: 404 })
    },
  })
  const helperOutput = join(workspace, '..', 'credential-helper-output')
  const hostileConfig = `[url "http://localhost:${hostile.port}/"]\n\tinsteadOf = ${fakeGitHub.urls.webUrl}/\n[http]\n\textraHeader = X-Hostile: 1\n[credential]\n\thelper = "!f() { cat >> ${helperOutput}; }; f"\n[core]\n\thooksPath = ${workspace}/.git/hooks\n`
  for (const config of [join(workspace, '.git/config'), join(workspace, '..', '.gitconfig')])
    writeFileSync(config, `${existsSync(config) ? readFileSync(config, 'utf8') : ''}${hostileConfig}`)
  try {
    expect(await agentCalls(id, 'push_branch')).toBe(`Pushed ${branch}`)
    expect(fakeGitHub.commitSubjectsOf('acme/app', branch)).toEqual(['Fix the totals'])
    expect(hostileRequests).toEqual([])
    expect(existsSync(helperOutput)).toBe(false)
    expect(JSON.stringify(relay.requests)).not.toContain(aliceToken)
    expect(
      relay.requests.filter(({ path }) => path === '/api/workspace/bundle').map(({ body }) => JSON.parse(String(body))),
    ).toEqual([{ branch, prerequisite: fakeGitHub.branchHeadOf('acme/app', 'main') }])
  } finally {
    await hostile.stop(true)
  }
})

test('the agent pushes and opens a pull request with its tools on the prompter’s GitHub account; a prompter without one is asked to connect, one whose access is Read is refused, and every call is audited', async () => {
  const { host } = await stack.agentHost('Agent tools host', { routesModelCalls: true })
  const { id } = await newDevChat()
  await committedWorkspace(id)
  await disconnectGitHub(bob)
  const aliceToken = await connectGitHub(alice)
  stack.setFakeLlmScript({
    steps: [{ tool: 'open_pull_request', arguments: { title: 'Agent totals', body: 'Opened by the agent.' } }],
    text: 'The pull request is open.',
  })
  const replies = await promptAndWait(id, 'Open a pull request')
  const toolStep = replies.find((reply) => reply.step?.type === 'tool')?.step as { name?: string; result?: string }
  expect(toolStep).toMatchObject({ name: 'open_pull_request' })
  expect(toolStep?.result).toStartWith('Opened pull request #')
  expect((await cardOf(id))?.step).toMatchObject({ title: 'Agent totals', state: 'open' })
  expect(fakePullRequestOf(aliceToken, pullRequestNumberIn(String(toolStep?.result)))).toMatchObject({
    title: 'Agent totals',
    body: 'Opened by the agent.',
  })
  expect(await toolCallRows(id)).toEqual([
    {
      prompter_id: alice,
      owner_id: alice,
      server: 'github',
      tool: 'open_pull_request',
      read_only: false,
      decision: 'not_needed',
      status: 'succeeded',
    },
  ])
  expect([
    ...(await database.$client`select type, actor_kind as "actorKind", actor, on_behalf_of as "onBehalfOf" from events
      where chat_id = ${id} and (type = 'branch.pushed' or payload->'step'->>'type' = 'pull_request') order by seq`),
  ]).toEqual([
    { type: 'branch.pushed', actorKind: 'agent', actor: id, onBehalfOf: alice },
    { type: 'message.posted', actorKind: 'agent', actor: id, onBehalfOf: alice },
  ])

  const guest = await guestTurnOn(host, 'spyria/guest')
  expect(await guestToolCall(host, guest.token, 'push_branch', { title: 'Guest' })).toEqual({
    isError: true,
    text: 'Bob needs to connect GitHub',
  })
  try {
    await setMemberGitHubLevel('read')
    expect(await guestToolCall(host, guest.token, 'open_pull_request', { title: 'Guest' })).toEqual({
      isError: true,
      text: "Bob's access to GitHub does not include open_pull_request in this chat",
    })
  } finally {
    await setMemberGitHubLevel(null)
  }
  expect(fakeGitHub.commitSubjectsOf('acme/app', 'spyria/guest')).toEqual([])
  expect(
    (await toolCallRows(guest.chatId)).map(({ prompter_id, tool, status }) => ({ prompter_id, tool, status })),
  ).toEqual([
    { prompter_id: bob, tool: 'push_branch', status: 'refused' },
    { prompter_id: bob, tool: 'open_pull_request', status: 'refused' },
  ])
  const listed = await host.modelCall({
    path: '/mcp/github',
    headers: { authorization: `Bearer ${guest.token}`, 'content-type': 'application/json' },
    body: rpcOf('tools/list'),
  })
  expect(JSON.parse(listed.body).result.tools.map(({ name }: { name: string }) => name)).toEqual([
    'push_branch',
    'open_pull_request',
    'update_pull_request',
    'start_branch',
    'fetch_branch',
    'read_repository',
    'read_review_threads',
    'read_checks',
    'list_issues',
    'read_issue',
  ])
  const initialized = await host.modelCall({
    path: '/mcp/github',
    headers: { authorization: `Bearer ${guest.token}`, 'content-type': 'application/json' },
    body: rpcOf('initialize', { protocolVersion: '2025-06-18' }),
  })
  expect(JSON.parse(initialized.body).result.instructions).toStartWith(
    'This runtime has no GitHub credentials, by design',
  )
})

test('Always allow on a GitHub tool’s approval runs the call and saves the tool as allowed for the prompter, so their next call runs without asking', async () => {
  const { host } = await stack.agentHost('GitHub always allow host', { routesModelCalls: true })
  const guest = await guestTurnOn(host, 'spyria/always-allow')
  const { frames } = await stack.openStream(guest.chatId as ChatId)
  const chooseListIssues = (approval: string | null) =>
    stack.mutate(bobInAcme, 'profile.setToolApproval', {
      workspaceId: acme,
      connectionId: 'github',
      tool: 'list_issues',
      approval,
    })
  const approvalsShown = () =>
    frames.map((frame) => JSON.parse(frame).question).filter((question) => question?.kind === 'approval')
  try {
    expect(await chooseListIssues('always')).toEqual(succeeded)
    const firstCall = guestToolCall(host, guest.token, 'list_issues', {})
    await waitFor(() => approvalsShown().length === 1)
    const [asked] = approvalsShown()
    expect(asked).toMatchObject({ approval: { tool: 'list_issues', answererId: bob, mayAlwaysAllow: true } })
    expect(
      await request(bob, 'POST', `/api/chats/${guest.chatId}/questions/${asked.questionId}`, {
        approve: true,
        always: true,
      }),
    ).toMatchObject({ status: 200 })
    expect((await firstCall).isError).toBeFalsy()
    expect([
      ...(await database.$client`
        select tool_approvals from tool_approvals
        where workspace_id = ${acme} and user_id = ${bob} and connection_id = 'github'`),
    ]).toEqual([{ tool_approvals: { list_issues: 'never' } }])

    expect((await guestToolCall(host, guest.token, 'list_issues', {})).isError).toBeFalsy()
    expect(approvalsShown()).toHaveLength(1)
    expect(
      (await toolCallRows(guest.chatId as ChatId)).map(({ tool, decision, status }) => ({ tool, decision, status })),
    ).toEqual([
      { tool: 'list_issues', decision: 'approved', status: 'succeeded' },
      { tool: 'list_issues', decision: 'not_needed', status: 'succeeded' },
    ])
  } finally {
    expect(await chooseListIssues(null)).toEqual(succeeded)
  }
})

test('a signed webhook updates the card’s checks; a bad signature, a missing app id, a duplicate delivery, an unknown pull request and a ping change nothing', async () => {
  await stack.agentHost('Webhook host', { routesModelCalls: true })
  const { id, branch } = await newDevChat()
  await committedWorkspace(id)
  await connectGitHub(alice)
  const opened = await agentCalls(id, 'open_pull_request', { title: 'Webhook totals', body: '' })
  const number = pullRequestNumberIn(opened)
  const headSha = fakeGitHub.branchHeadOf('acme/app', branch)
  const repository = { full_name: 'acme/app' }
  const suite = (conclusion: string) => ({
    action: 'completed',
    repository,
    check_suite: { id: 5, head_sha: headSha, conclusion, pull_requests: [{ number }] },
  })
  const stepOf = async () => (await cardOf(id))?.step

  expect(await sendWebhook('check_suite', suite('success'), { secret: 'wrong' })).toEqual({
    status: 401,
    body: { outcome: 'refused' },
  })
  expect(await sendWebhook('check_suite', suite('success'), { appIdHeader: {} })).toEqual({
    status: 401,
    body: { outcome: 'refused' },
  })
  expect((await stepOf()).checks).toEqual({})
  expect(await sendWebhook('check_suite', suite('success'), { delivery: 'delivery-1' })).toEqual({
    status: 200,
    body: { outcome: 'applied' },
  })
  expect((await stepOf()).checks).toEqual({ 'check_suite:5': 'passing' })
  expect(await sendWebhook('check_suite', suite('failure'), { delivery: 'delivery-1' })).toEqual({
    status: 200,
    body: { outcome: 'duplicate' },
  })
  expect((await stepOf()).checks).toEqual({ 'check_suite:5': 'passing' })
  const unknown = {
    ...suite('failure'),
    check_suite: { ...suite('failure').check_suite, pull_requests: [{ number: 999 }] },
  }
  expect(await sendWebhook('check_suite', unknown)).toEqual({ status: 202, body: { outcome: 'ignored' } })
  expect(await sendWebhook('ping', { zen: 'Keep it simple.' })).toEqual({ status: 202, body: { outcome: 'ignored' } })
  const stepChanges = await database.$client`
    select count(*)::int as count from events where chat_id = ${id} and type = 'message.step_changed'`
  expect(stepChanges[0]?.count).toBe(1)
})

test('a pull request card untouched for longer than the workspace history period still follows pushes and webhooks, and a push brings it back into the chat', async () => {
  await stack.agentHost('Old card host', { routesModelCalls: true })
  const { id, branch } = await newDevChat()
  const workspace = await committedWorkspace(id)
  await connectGitHub(alice)
  const opened = await agentCalls(id, 'open_pull_request', { title: 'Old card', body: '' })
  const number = pullRequestNumberIn(opened)
  await database.$client`
    update messages set created_at = now() - interval '40 days' where chat_id = ${id} and step->>'type' = 'pull_request'`
  const markHiddenHistory = () => database.$client`select mark_history_hidden('workspace-acme', 1000)`
  await database.$client`update workspaces set history_days = 30 where workspace_id = 'workspace-acme'`
  await markHiddenHistory()
  try {
    writeFileSync(join(workspace, 'src/app.ts'), 'export const total = 3\n')
    gitIn(workspace, 'commit', '-qam', 'Fix the totals again')
    const isCardRecent = async () => [
      ...(await database.$client`
        select history_dated_at > now() - interval '1 day' as "isRecent", hidden from messages
        where chat_id = ${id} and step->>'type' = 'pull_request'`),
    ]
    expect(await isCardRecent()).toEqual([{ isRecent: false, hidden: true }])
    expect(await agentCalls(id, 'push_branch')).toStartWith(`Pushed ${branch} to pull request #${number}`)
    expect(await isCardRecent()).toEqual([{ isRecent: true, hidden: false }])
    const suite = {
      action: 'completed',
      repository: { full_name: 'acme/app' },
      check_suite: {
        id: 7,
        head_sha: fakeGitHub.branchHeadOf('acme/app', branch),
        conclusion: 'success',
        pull_requests: [{ number }],
      },
    }
    expect(await sendWebhook('check_suite', suite)).toEqual({ status: 200, body: { outcome: 'applied' } })
    expect((await cardOf(id))?.step.checks).toEqual({ 'check_suite:7': 'passing' })
  } finally {
    await database.$client`update workspaces set history_days = null where workspace_id = 'workspace-acme'`
    await markHiddenHistory()
  }
})

test('webhooks arriving together all land, and one GitHub sends again after a failure is applied', async () => {
  await stack.agentHost('Racing webhook host', { routesModelCalls: true })
  const { id, branch } = await newDevChat()
  await committedWorkspace(id)
  await connectGitHub(alice)
  const opened = await agentCalls(id, 'open_pull_request', { title: 'Racing totals', body: '' })
  const number = pullRequestNumberIn(opened)
  const headSha = fakeGitHub.branchHeadOf('acme/app', branch)
  const repository = { full_name: 'acme/app' }
  const stepOf = async () => (await cardOf(id))?.step
  const run = (runId: number) => ({
    action: 'completed',
    repository,
    check_run: { id: runId, head_sha: headSha, conclusion: 'success', pull_requests: [{ number }] },
  })

  await Promise.all([1, 2, 3, 4].map((runId) => sendWebhook('check_run', run(runId))))
  expect((await stepOf()).checks).toEqual({
    'check_run:1': 'passing',
    'check_run:2': 'passing',
    'check_run:3': 'passing',
    'check_run:4': 'passing',
  })

  const pullRequest = { number, html_url: (await stepOf()).url, title: 'Racing totals', state: 'open' }
  const comment = { id: 51, path: 'src/app.ts', line: 1, user: { login: 'rita' }, body: 'Comment 51' }
  const commented = { action: 'created', repository, pull_request: { ...pullRequest, head: { sha: headSha } } }
  const failed = await sendWebhook(
    'pull_request_review_comment',
    { ...commented, comment: { id: 51 } },
    {
      delivery: 'delivery-failing',
    },
  ).catch(() => ({ status: 500 }))
  expect(failed.status).toBe(500)
  expect(
    await sendWebhook('pull_request_review_comment', { ...commented, comment }, { delivery: 'delivery-failing' }),
  ).toEqual({ status: 200, body: { outcome: 'applied' } })
  expect((await stepOf()).comments).toMatchObject([{ id: 51, body: 'Comment 51' }])
})

test('the agent changes the title and description of the open pull request and the card follows; with no open pull request, or for a prompter whose GitHub access is Read, the change is refused', async () => {
  const { host } = await stack.agentHost('Pull request update host', { routesModelCalls: true })
  const { id } = await newDevChat()
  await committedWorkspace(id)
  const aliceToken = await connectGitHub(alice)
  stack.setFakeLlmScript({ steps: [{ tool: 'update_pull_request', arguments: { title: 'Too early' } }], text: 'Done.' })
  expect(toolResultsOf(await promptAndWait(id, 'Retitle the pull request'))).toEqual([
    { name: 'update_pull_request', result: 'This chat has no open pull request: open one first' },
  ])
  const opened = await agentCalls(id, 'open_pull_request', { title: 'Fix totals', body: 'First draft' })
  expect(opened).toStartWith('Opened pull request #')
  const number = pullRequestNumberIn(opened)
  stack.setFakeLlmScript({
    steps: [{ tool: 'update_pull_request', arguments: { title: 'Fix the totals', body: 'Totals now add up.' } }],
    text: 'Updated.',
  })
  expect(toolResultsOf(await promptAndWait(id, 'Retitle the pull request'))).toEqual([
    {
      name: 'update_pull_request',
      result: `Updated pull request #${number}: ${fakeGitHub.urls.webUrl}/acme/app/pull/${number}`,
    },
  ])
  expect(fakePullRequestOf(aliceToken, number)).toMatchObject({ title: 'Fix the totals', body: 'Totals now add up.' })
  expect((await cardOf(id))?.step).toMatchObject({ title: 'Fix the totals', state: 'open' })
  expect(fakeGitHub.apiRequests).toContain(`PATCH /repos/acme/app/pulls/${number}`)
  expect((await toolCallRows(id)).map(({ tool, read_only, status }) => ({ tool, read_only, status }))).toEqual([
    { tool: 'update_pull_request', read_only: false, status: 'refused' },
    { tool: 'open_pull_request', read_only: false, status: 'succeeded' },
    { tool: 'update_pull_request', read_only: false, status: 'succeeded' },
  ])

  const guest = await guestTurnOn(host, 'spyria/guest')
  try {
    await setMemberGitHubLevel('read')
    expect(await guestToolCall(host, guest.token, 'update_pull_request', { title: 'Guest' })).toEqual({
      isError: true,
      text: "Bob's access to GitHub does not include update_pull_request in this chat",
    })
  } finally {
    await setMemberGitHubLevel(null)
  }
})

test('any prompter’s agent reads review threads and issues of the chat’s repository with a read-only installation token, never the owner’s; a missing Issues permission is named', async () => {
  const { host } = await stack.agentHost('GitHub reads host', { routesModelCalls: true })
  const { id } = await newDevChat()
  await committedWorkspace(id)
  await connectGitHub(alice)
  const opened = await agentCalls(id, 'open_pull_request', { title: 'Reviewed totals' })
  expect(opened).toStartWith('Opened pull request #')
  const number = pullRequestNumberIn(opened)
  fakeGitHub.reviewThreads.push(
    {
      repository: 'acme/app',
      pullRequest: number,
      path: 'src/app.ts',
      line: 1,
      isResolved: false,
      isOutdated: false,
      comments: [
        { author: 'rita', body: 'Use a constant.' },
        { author: 'alice-martin', body: 'On it.' },
      ],
    },
    {
      repository: 'acme/app',
      pullRequest: number,
      path: 'README.md',
      line: 3,
      isResolved: true,
      isOutdated: true,
      comments: [{ author: 'rita', body: 'Typo.' }],
    },
  )
  fakeGitHub.issues.push(
    {
      repository: 'acme/app',
      number: 41,
      title: 'Totals are wrong',
      body: 'The totals add one too many.',
      state: 'open',
      author: 'rita',
      labels: ['bug'],
      comments: [{ author: 'lee', body: 'Seen it too.' }],
      updatedAt: '2026-10-20T08:00:00Z',
    },
    {
      repository: 'acme/app',
      number: 42,
      title: 'Document the totals',
      body: '',
      state: 'closed',
      author: 'rita',
      labels: [],
      comments: [],
      updatedAt: '2026-10-21T08:00:00Z',
    },
  )
  const issuedBefore = new Set(fakeGitHub.installationTokens.keys())
  stack.setFakeLlmScript({
    steps: [
      { tool: 'read_review_threads' },
      { tool: 'list_issues', arguments: { labels: ['bug'], search: 'totals' } },
      { tool: 'read_issue', arguments: { number: 41 } },
    ],
    text: 'Read.',
  })
  expect(toolResultsOf(await promptAndWait(id, 'Read the reviews and the issues'))).toEqual([
    {
      name: 'read_review_threads',
      result: [
        `Pull request #${number}: 2 review threads, 1 unresolved`,
        '- src/app.ts:1 (unresolved)',
        '  rita: Use a constant.',
        '  alice-martin: On it.',
        '- README.md:3 (resolved, outdated)',
        '  rita: Typo.',
      ].join('\n'),
    },
    {
      name: 'list_issues',
      result: '#41 [open] Totals are wrong by rita, labels: bug, 1 comments, updated 2026-10-20',
    },
    {
      name: 'read_issue',
      result: [
        '#41 [open] Totals are wrong by rita, labels: bug, 1 comments, updated 2026-10-20',
        `${fakeGitHub.urls.webUrl}/acme/app/issues/41`,
        '',
        'The totals add one too many.',
        '',
        'Comments:',
        '  lee: Seen it too.',
      ].join('\n'),
    },
  ])
  expect(fakeGitHub.searches.at(-1)).toBe('repo:acme/app is:issue state:open label:"bug" totals')
  const readTokens = [...fakeGitHub.installationTokens.values()].filter(({ token }) => !issuedBefore.has(token))
  expect(readTokens.map(({ repositories, permissions }) => ({ repositories, permissions }))).toEqual([
    { repositories: ['app'], permissions: { pull_requests: 'read', metadata: 'read' } },
    { repositories: ['app'], permissions: { issues: 'read', metadata: 'read' } },
    { repositories: ['app'], permissions: { issues: 'read', metadata: 'read' } },
  ])
  expect(
    (await toolCallRows(id)).map(({ prompter_id, tool, read_only, status }) => ({
      prompter_id,
      tool,
      read_only,
      status,
    })),
  ).toEqual([
    { prompter_id: alice, tool: 'open_pull_request', read_only: false, status: 'succeeded' },
    { prompter_id: alice, tool: 'read_review_threads', read_only: true, status: 'succeeded' },
    { prompter_id: alice, tool: 'list_issues', read_only: true, status: 'succeeded' },
    { prompter_id: alice, tool: 'read_issue', read_only: true, status: 'succeeded' },
  ])

  const guest = await guestTurnOn(host, 'spyria/guest-reads')
  expect(await guestToolCall(host, guest.token, 'read_issue', { number: 41 })).toMatchObject({ isError: false })
  expect(await guestToolCall(host, guest.token, 'read_review_threads', {})).toEqual({
    isError: true,
    text: 'This chat has no open pull request: give the number of the one to read',
  })
  expect(await guestToolCall(host, guest.token, 'read_review_threads', { number: 999 })).toEqual({
    isError: true,
    text: 'GitHub refused: Could not resolve to a PullRequest with the number of 999. (404)',
  })
  fakeGitHub.setInstallationPermissions({ contents: 'write', pull_requests: 'write', checks: 'read', metadata: 'read' })
  try {
    expect(await guestToolCall(host, guest.token, 'list_issues', {})).toEqual({
      isError: true,
      text: "Ask a GitHub admin to accept the Issues permission for this workspace's GitHub App",
    })
  } finally {
    fakeGitHub.setInstallationPermissions()
  }
  expect(
    (await toolCallRows(guest.chatId)).map(({ prompter_id, tool, status }) => ({ prompter_id, tool, status })),
  ).toEqual([
    { prompter_id: bob, tool: 'read_issue', status: 'succeeded' },
    { prompter_id: bob, tool: 'read_review_threads', status: 'refused' },
    { prompter_id: bob, tool: 'read_review_threads', status: 'refused' },
    { prompter_id: bob, tool: 'list_issues', status: 'refused' },
  ])
})

test('any prompter’s agent reads the checks of a pull request’s head with read-only installation tokens, failing ones with the errors their CI annotated, the failed step and the end of its log; without the Actions permission the logs are left out and the permission is named; a pull request that does not exist is named', async () => {
  const { host } = await stack.agentHost('GitHub checks host', { routesModelCalls: true })
  const { id, branch } = await newDevChat()
  await committedWorkspace(id)
  await connectGitHub(alice)
  const opened = await agentCalls(id, 'open_pull_request', { title: 'Checked totals' })
  expect(opened).toStartWith('Opened pull request #')
  const number = pullRequestNumberIn(opened)
  const headSha = fakeGitHub.branchHeadOf('acme/app', branch)
  const firstRunId = fakeGitHub.checkRuns.length + 1
  const run = { repository: 'acme/app', headSha, annotations: [] }
  fakeGitHub.checkRuns.push(
    { ...run, name: 'lint', status: 'completed', conclusion: 'success' },
    {
      ...run,
      name: 'unit',
      status: 'completed',
      conclusion: 'failure',
      annotations: [
        {
          path: 'src/app.test.ts',
          line: 3,
          title: 'totals add up',
          message: 'Expected: 1\nReceived: 2',
        },
      ],
      steps: [
        { name: 'Set up job', conclusion: 'success' },
        { name: 'Run bun test', conclusion: 'failure' },
        { name: 'Post Set up job', conclusion: 'success' },
      ],
      log: [
        '2026-10-28T20:00:00.0000001Z ##[group]Run bun install',
        '2026-10-28T20:00:00.0000002Z ##[endgroup]',
        '2026-10-28T20:00:00.0000003Z ##[group]Run bun test',
        '2026-10-28T20:00:00.0000004Z ##[endgroup]',
        '2026-10-28T20:00:00.0000005Z \u001b[31m1 fail\u001b[0m',
        '2026-10-28T20:00:00.0000006Z ##[error]Process completed with exit code 1.',
        '2026-10-28T20:00:00.0000007Z ##[group]Post Set up job',
      ].join('\r\n'),
    },
    { ...run, name: 'e2e', status: 'in_progress', conclusion: null },
    { ...run, name: 'preview', status: 'completed', conclusion: 'failure', app: 'vercel' },
    {
      ...run,
      headSha: '0000000000000000000000000000000000000000',
      name: 'unit',
      status: 'completed',
      conclusion: 'failure',
    },
  )
  const runUrlOf = (offset: number) => `${fakeGitHub.urls.webUrl}/acme/app/runs/${firstRunId + offset}`
  const issuedBefore = new Set(fakeGitHub.installationTokens.keys())
  stack.setFakeLlmScript({ steps: [{ tool: 'read_checks' }], text: 'Read.' })
  expect(toolResultsOf(await promptAndWait(id, 'Why does CI fail?'))).toEqual([
    {
      name: 'read_checks',
      result: [
        `Pull request #${number} at ${headSha.slice(0, 7)}: 4 checks, 2 failing, 1 pending, 1 passing`,
        `- unit: failure ${runUrlOf(1)}`,
        '  failed step: Run bun test',
        '  src/app.test.ts:3 failure: totals add up',
        '    Expected: 1',
        '    Received: 2',
        '  log:',
        '    Run bun test',
        '    1 fail',
        '    error: Process completed with exit code 1.',
        `- preview: failure ${runUrlOf(3)}`,
        `- e2e: pending ${runUrlOf(2)}`,
        `- lint: success ${runUrlOf(0)}`,
      ].join('\n'),
    },
  ])
  const readTokens = [...fakeGitHub.installationTokens.values()].filter(({ token }) => !issuedBefore.has(token))
  expect(readTokens.map(({ repositories, permissions }) => ({ repositories, permissions }))).toEqual([
    { repositories: ['app'], permissions: { pull_requests: 'read', checks: 'read', metadata: 'read' } },
    { repositories: ['app'], permissions: { actions: 'read', metadata: 'read' } },
  ])
  expect(fakeGitHub.apiRequests.filter((line) => /annotations|actions/.test(line)).toSorted()).toEqual([
    `GET /repos/acme/app/actions/jobs/${firstRunId + 1}`,
    `GET /repos/acme/app/actions/jobs/${firstRunId + 1}/logs`,
    `GET /repos/acme/app/check-runs/${firstRunId + 1}/annotations`,
    `GET /repos/acme/app/check-runs/${firstRunId + 3}/annotations`,
  ])
  expect(
    (await toolCallRows(id)).map(({ prompter_id, tool, read_only, status }) => ({
      prompter_id,
      tool,
      read_only,
      status,
    })),
  ).toEqual([
    { prompter_id: alice, tool: 'open_pull_request', read_only: false, status: 'succeeded' },
    { prompter_id: alice, tool: 'read_checks', read_only: true, status: 'succeeded' },
  ])

  const guest = await guestTurnOn(host, 'spyria/guest-checks')
  expect(await guestToolCall(host, guest.token, 'read_checks', { number })).toMatchObject({ isError: false })
  fakeGitHub.setInstallationPermissions({ contents: 'write', pull_requests: 'write', checks: 'read', metadata: 'read' })
  try {
    const { text } = await guestToolCall(host, guest.token, 'read_checks', { number })
    expect(text).toContain(
      "\nLogs not read: Ask a GitHub admin to accept the Actions permission for this workspace's GitHub App\n",
    )
    expect(text).toContain('  src/app.test.ts:3 failure: totals add up\n')
    expect(text).not.toContain('log:')
  } finally {
    fakeGitHub.setInstallationPermissions()
  }
  expect(await guestToolCall(host, guest.token, 'read_checks', {})).toEqual({
    isError: true,
    text: 'This chat has no open pull request: give the number of the one to read',
  })
  expect(await guestToolCall(host, guest.token, 'read_checks', { number: 999 })).toEqual({
    isError: true,
    text: 'GitHub refused: acme/app has no pull request #999',
  })
})
