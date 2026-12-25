import { expect, setDefaultTimeout, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { seedModelCall } from '@spyria/db/testing'
import { type ChatId, type DevLoopSettings, defaultContinuations } from '@spyria/kernel'
import { fakeGitHubAppId } from './testing/fake-github.ts'
import { startGitHubStack } from './testing/github-stack.ts'
import { acme, addLlmKey, alice, bob, failedWith, lee, leeInAcme, succeeded, waitFor } from './testing/testing.ts'

setDefaultTimeout(120_000)
const { stack, fakeGitHub, request, configureGitHubApp, connectGitHub, newDevChat } = await startGitHubStack({
  routing: true,
})
const { app, database } = stack
const webhookSecret = 'whsec-merged-pull-requests-0123'
await configureGitHubApp(webhookSecret)
await connectGitHub(alice)

const settingsWith = (continuations = defaultContinuations): DevLoopSettings => ({
  rules: [
    {
      repository: 'acme/app',
      isOn: true,
      timeLimitMinutes: 240,
      costLimitMicros: null,
      continuations,
      steps: [{ kind: 'pull_request' }],
    },
  ],
})
const setDevLoop = (settings: DevLoopSettings) =>
  stack.mutate({ workspaceId: acme, userId: alice }, 'workspace.setDevLoop', { workspaceId: acme, settings })
const committing = (line: string, message: string) => ({
  command: `echo '${line}' >> src/app.ts && git -c user.name=Pi -c user.email=pi@example.com commit -qam '${message}'`,
})
const finishing = (title: string, remaining?: string) => ({
  tool: 'finish_work',
  arguments: { title, body: `${title}, tested by hand`, ...(remaining && { remaining }) },
})
const startingBranch = { tool: 'start_branch', arguments: { name: 'Refresh timings' } }

const sendWebhook = async (event: string, payload: object, delivery: string = crypto.randomUUID()) => {
  const body = JSON.stringify(payload)
  const response = await app.request('/api/github/webhooks', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': delivery,
      'x-github-hook-installation-target-id': fakeGitHubAppId,
      'x-hub-signature-256': `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`,
    },
    body,
  })
  return (await response.json()).outcome
}
const merge = (branch: string, delivery?: string) =>
  sendWebhook(
    'pull_request',
    {
      action: 'closed',
      repository: { full_name: 'acme/app' },
      pull_request: fakeGitHub.mergePullRequest('acme/app', branch),
    },
    delivery,
  )

const loopsOf = async (id: ChatId) =>
  (
    await database.$client`
      select step from messages where chat_id = ${id} and step->>'type' = 'dev_loop' order by seq`
  ).map(({ step }) => step as Record<string, unknown>)
const latestLoopOf = async (id: ChatId) => (await loopsOf(id)).at(-1)
const pullRequestCardsOf = async (id: ChatId) =>
  (
    await database.$client`
      select step from messages where chat_id = ${id} and step->>'type' = 'pull_request' order by seq`
  ).map(({ step }) => step as Record<string, unknown>)
const afterMergePromptsOf = async (id: ChatId) =>
  (
    await database.$client`
      select m.body, e.actor, e.actor_kind, e.on_behalf_of from messages m
      join events e on e.workspace_id = m.workspace_id and e.id = m.id
      where m.chat_id = ${id} and m.step->>'phase' = 'after_merge' order by m.seq`
  ).map((row) => ({ ...row }))
const noticesOf = async (id: ChatId) =>
  (await database.$client`select body from messages where chat_id = ${id} and kind = 'notice' order by seq`).map(
    ({ body }) => String(body),
  )
const workingBranchOf = async (id: ChatId) =>
  String((await database.$client`select git_branch from chats where id = ${id}`)[0]?.git_branch)
const loopEnds = (id: ChatId, count: number) =>
  waitFor(async () => {
    const loops = await loopsOf(id)
    return loops.length === count && ['done', 'stopped'].includes(String(loops.at(-1)?.state))
  }, 60_000)
const toolResultsOf = async (id: ChatId, tool: string) =>
  (
    await database.$client`
      select step->>'result' as result from messages
      where chat_id = ${id} and step->>'type' = 'tool' and step->>'name' = ${tool} order by seq`
  ).map(({ result }) => String(result))
const quietly = () => new Promise((resolve) => setTimeout(resolve, 3_000))

const withHostAndRules = async (settings: DevLoopSettings) => {
  await stack.agentHost('Continue after merge host', { routesModelCalls: true })
  expect(await setDevLoop(settings)).toEqual(succeeded)
}

const devChatWithPublishedWork = async (remaining: string | undefined) => {
  const { id, branch } = await newDevChat({ participants: [{ memberId: lee, roleId: 'editor' }] })
  stack.setFakeLlmScript({
    steps: [committing('export const total = 3', 'Change the totals'), finishing('Fix totals', remaining)],
    text: 'Done.',
    whenPrompted: [
      {
        includes: 'was merged into main',
        script: {
          steps: [startingBranch, committing('// timings', 'Refresh the timings'), finishing('Refresh timings')],
          text: 'Continued.',
        },
      },
    ],
  })
  await stack.answered(await stack.prompt(id, 'Fix the totals, then refresh the timings'))
  await loopEnds(id, 1)
  const [card] = await pullRequestCardsOf(id)
  return { id, branch, number: Number(card?.number) }
}

test('As a chat owner, I merge the pull request of an agent that said what is left, and the chat continues once on a new branch from the merged base, with its own pull request', async () => {
  await withHostAndRules(settingsWith())
  const { id, branch, number } = await devChatWithPublishedWork('Refresh the timings')
  expect(await latestLoopOf(id)).toMatchObject({ state: 'done', remaining: 'Refresh the timings' })
  expect(await pullRequestCardsOf(id)).toEqual([expect.objectContaining({ number, headBranch: branch })])

  const delivery = crypto.randomUUID()
  expect(await merge(branch, delivery)).toBe('applied')
  expect(await sendWebhook('pull_request', { action: 'closed' }, delivery)).toBe('duplicate')
  await loopEnds(id, 2)
  expect(await merge(branch)).toBe('applied')
  await quietly()

  expect(await afterMergePromptsOf(id)).toEqual([
    {
      body: `Pull request #${number} was merged into main. You said this was left to do after it:\n\nRefresh the timings\n\nIf work remains, call start_branch to start a new branch from the updated base, then continue and call finish_work when it is done. If nothing remains, say so and do not call start_branch.`,
      actor: 'dev_loop',
      actor_kind: 'system',
      on_behalf_of: alice,
    },
  ])
  const nextBranch = await workingBranchOf(id)
  expect(nextBranch).toStartWith('spyria/refresh-timings-')
  expect(await toolResultsOf(id, 'start_branch')).toEqual([
    expect.stringMatching(new RegExp(`^Started ${nextBranch} from main at [0-9a-f]{7}: commit there`)),
  ])
  expect(await loopsOf(id)).toMatchObject([
    { state: 'done' },
    { state: 'done', continuation: 1, remaining: null, summary: { title: 'Refresh timings' } },
  ])
  const [merged, next] = await pullRequestCardsOf(id)
  expect(merged).toMatchObject({ number, state: 'merged', headBranch: branch })
  expect(next).toMatchObject({ state: 'open', headBranch: nextBranch })
  expect(fakeGitHub.commitSubjectsOf('acme/app', nextBranch)).toEqual(['Refresh the timings'])
  expect(
    (
      await database.$client`select actor_kind, payload from events where chat_id = ${id} and type = 'branch.started'`
    ).map((row) => ({ ...row })),
  ).toEqual([
    {
      actor_kind: 'agent',
      payload: { branch: nextBranch, baseBranch: 'main', head: fakeGitHub.branchHeadOf('acme/app', 'main') },
    },
  ])

  const commits = await request(alice, 'GET', `/api/chats/${id}/pull-requests/${number}/commits`)
  expect(commits.status).toBe(200)
  expect(String(commits.body.log).split('\0').slice(1, 3)).toEqual(['Change the totals', 'Pi'])
  expect(String(commits.body.commitPatches)).toContain('+export const total = 3')
  expect((await request(lee, 'GET', `/api/chats/${id}/pull-requests/${number}/commits`)).status).toBe(200)
  expect((await request(bob, 'GET', `/api/chats/${id}/pull-requests/${number}/commits`)).status).toBe(403)
  expect((await request(alice, 'GET', `/api/chats/${id}/pull-requests/999/commits`)).body).toMatchObject({
    error: 'pull_request_not_in_chat',
  })
})

test('As a chat owner, work the agent commits on the branch of a pull request merged with a merge commit reaches GitHub in a new pull request when it finishes', async () => {
  await withHostAndRules(settingsWith())
  const { id, branch, number } = await devChatWithPublishedWork(undefined)
  const merged = fakeGitHub.mergePullRequest('acme/app', branch, { withMergeCommit: true })
  expect(
    await sendWebhook('pull_request', {
      action: 'closed',
      repository: { full_name: 'acme/app' },
      pull_request: merged,
    }),
  ).toBe('applied')
  stack.setFakeLlmScript({
    steps: [
      { tool: 'read_checks', arguments: {} },
      { tool: 'fetch_branch', arguments: { branch: 'main' } },
      { command: 'git merge -q --ff-only origin/main' },
      committing('// timings', 'Refresh the timings'),
      finishing('Refresh timings'),
    ],
    text: 'Done.',
  })
  await stack.answered(await stack.prompt(id, 'Refresh the timings too'))
  await loopEnds(id, 2)

  expect(await toolResultsOf(id, 'read_checks')).toEqual([
    'This chat has no open pull request: give the number of the one to read',
  ])
  expect(await latestLoopOf(id)).toMatchObject({ state: 'done', summary: { title: 'Refresh timings' } })
  const [first, next] = await pullRequestCardsOf(id)
  expect(first).toMatchObject({ number, state: 'merged', headBranch: branch })
  expect(next).toMatchObject({ number: number + 1, state: 'open', headBranch: branch })
  expect(fakeGitHub.commitSubjectsOf('acme/app', branch)).toEqual(['Refresh the timings'])
})

test('As a chat owner, a pull request closed without merging, a pull request that finishes the work, or Continue on its own turned off leaves the chat quiet; only I may turn it off', async () => {
  await withHostAndRules(settingsWith())
  const closed = await devChatWithPublishedWork('Refresh the timings')
  const [card] = await pullRequestCardsOf(closed.id)
  expect(
    await sendWebhook('pull_request', {
      action: 'closed',
      repository: { full_name: 'acme/app' },
      pull_request: {
        number: closed.number,
        html_url: card?.url,
        title: 'Fix totals',
        state: 'closed',
        head: { sha: card?.headSha },
      },
    }),
  ).toBe('applied')

  const finished = await devChatWithPublishedWork(undefined)
  expect(await merge(finished.branch)).toBe('applied')

  const switchedOff = await devChatWithPublishedWork('Refresh the timings')
  const switchOf = (userId: string, isOn: boolean) =>
    stack.mutate({ workspaceId: acme, userId }, 'conversation.switchContinueOnItsOwn', {
      workspaceId: acme,
      chatId: switchedOff.id,
      isOn,
    })
  expect(await switchOf(lee, false)).toEqual(failedWith('Only Alice can change this in the chat'))
  expect(await switchOf(alice, false)).toEqual(succeeded)
  expect(await latestLoopOf(switchedOff.id)).toMatchObject({ continueAfterMerge: false })
  expect(await merge(switchedOff.branch)).toBe('applied')

  await quietly()
  for (const { id } of [closed, finished, switchedOff]) {
    expect(await afterMergePromptsOf(id)).toEqual([])
    expect(await loopsOf(id)).toHaveLength(1)
  }
})

test('As a chat owner, the chat stops continuing after the number of pull requests in a row the rules allow, and says so', async () => {
  await withHostAndRules(settingsWith(1))
  const { id, branch } = await devChatWithPublishedWork('Refresh the timings')
  stack.setFakeLlmScript({
    steps: [],
    text: 'Done.',
    whenPrompted: [
      {
        includes: 'was merged into main',
        script: {
          steps: [
            startingBranch,
            committing('// timings', 'Refresh the timings'),
            finishing('Refresh timings', 'Clean up'),
          ],
          text: 'Continued.',
        },
      },
    ],
  })
  expect(await merge(branch)).toBe('applied')
  await loopEnds(id, 2)
  const [, next] = await pullRequestCardsOf(id)
  expect(await merge(String(next?.headBranch))).toBe('applied')
  await waitFor(async () => (await noticesOf(id)).includes('Stopped after 1 automatic run in a row: write to continue'))
  expect(await afterMergePromptsOf(id)).toHaveLength(1)
  expect(await loopsOf(id)).toHaveLength(2)

  stack.setFakeLlmScript({
    steps: [startingBranch, committing('// cleaned', 'Clean up'), finishing('Clean up', 'Refresh the docs')],
    text: 'Cleaned.',
  })
  await stack.answered(await stack.prompt(id, 'Clean up'))
  await loopEnds(id, 3)
  const [, , cleanUp] = await pullRequestCardsOf(id)
  expect(await merge(String(cleanUp?.headBranch))).toBe('applied')
  await waitFor(async () => (await afterMergePromptsOf(id)).length === 2)
})

test('As a chat owner whose AI budget is used up, merging posts the budget notice instead of continuing', async () => {
  await withHostAndRules(settingsWith())
  const { id, branch } = await devChatWithPublishedWork('Refresh the timings')
  expect(
    await request(alice, 'POST', '/api/budgets', { roleId: 'admin', dollars: { day: 1, week: null, month: null } }),
  ).toMatchObject({ status: 200 })
  await seedModelCall(database, alice, 1_000_000)
  try {
    expect(await merge(branch)).toBe('applied')
    await waitFor(async () => (await noticesOf(id)).includes('Stopped: the daily AI budget of Alice is used up'))
    expect(await afterMergePromptsOf(id)).toEqual([])
    expect(await loopsOf(id)).toHaveLength(1)
  } finally {
    await database.$client`delete from role_budgets`
    await database.$client`delete from model_calls`
    await database.$client`delete from usage_entries`
  }
})

test("As an editor in someone else's dev chat, my prompt cannot start a new branch, and nobody can while the pull request is open", async () => {
  await withHostAndRules(settingsWith())
  const { id, number } = await devChatWithPublishedWork('Refresh the timings')
  stack.setFakeLlmScript({ steps: [startingBranch], text: 'Tried.' })
  await stack.answered(await stack.prompt(id, 'Start the next branch'))
  await waitFor(async () => (await stack.turnOf(id)) === null, 20_000)
  await connectGitHub(lee)
  await addLlmKey(lee, 'Mistral')
  expect(
    await stack.mutate(leeInAcme, 'profile.setToolApproval', {
      workspaceId: acme,
      connectionId: 'github',
      tool: 'start_branch',
      approval: 'never',
    }),
  ).toEqual(succeeded)
  await stack.answered(await stack.prompt(id, 'Start the next branch', leeInAcme))
  await waitFor(async () => (await stack.turnOf(id)) === null, 20_000)
  expect(await toolResultsOf(id, 'start_branch')).toEqual([
    `Pull request #${number} is still open: start a new branch once it is merged or closed`,
    "Only Alice's prompts start a new branch in this chat",
  ])
})
