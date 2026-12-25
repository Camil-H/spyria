import type { WorkerStack } from '../stack'
import {
  type AgentScript,
  configureGitHubApp,
  connectGitHub,
  expect,
  finished,
  type Locator,
  mainOf,
  messageContaining,
  messageItemsOf,
  newDevChat,
  openPrompterWithKey,
  type Page,
  panelTabOf,
  sendMessage,
  sendWebhook,
  serverUrl,
  tabPanelOf,
  test,
} from './fixtures'

test.describe.configure({ mode: 'default' })

const committing = (line: string, subject: string) => ({
  command: `echo '${line}' >> src/app.ts && git -c user.name='Pi Agent' -c user.email=agent@example.com commit -qam '${subject}'`,
})
const finishing = (title: string, remaining?: string) => ({
  tool: 'finish_work',
  arguments: { title, body: `${title}, tested by hand`, ...(remaining && { remaining }) },
})
const startingBranch = { tool: 'start_branch', arguments: { name: 'Refresh timings' } }
const continuing = (steps: object[]) => [{ includes: 'was merged into', script: { steps, text: 'Continued.' } }]

const newBaseBranch = async () => {
  const branch = `e2e-base-${crypto.randomUUID().slice(0, 8)}`
  await fetch(`${serverUrl}/test/github-commit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repository: 'acme/app',
      branch,
      files: { [`docs/${branch}.md`]: 'base\n' },
      message: 'Start the base',
    }),
  })
  return branch
}
const workingBranchOf = async (workerStack: WorkerStack, chatId: string) => {
  const [{ git_branch: branch } = {}] = await workerStack.database
    .$client`select git_branch from chats where id = ${chatId}`
  return String(branch)
}
const merge = async (workerStack: WorkerStack, chatId: string) => {
  const branch = await workingBranchOf(workerStack, chatId)
  const merged = await fetch(`${serverUrl}/test/github-merge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository: 'acme/app', branch }),
  })
  expect(await sendWebhook(workerStack, 'pull_request', { action: 'closed', pull_request: await merged.json() })).toBe(
    200,
  )
}
const gatedDevChat = async (
  page: Page,
  workerStack: WorkerStack,
  agentScript: AgentScript,
  { name, remaining, continuations }: { name: string; remaining?: string; continuations?: number },
) => {
  const rules = {
    repository: 'acme/app',
    isOn: true,
    timeLimitMinutes: 240,
    costLimitMicros: null,
    steps: [{ kind: 'pull_request' }],
    ...(continuations !== undefined && { continuations }),
  }
  await workerStack.database.$client`
    update workspaces set dev_loop = ${JSON.stringify({ rules: [rules] })}::jsonb where workspace_id = 'workspace-acme'`
  await configureGitHubApp(page)
  await connectGitHub(page)
  const chatId = await newDevChat(page, name, 'acme/app', await newBaseBranch())
  await agentScript(chatId, {
    steps: [committing('// totals', 'Fix the totals'), finishing('Fix the totals', remaining)],
    text: 'Done.',
    whenPrompted: continuing([
      startingBranch,
      committing('// timings', 'Refresh the timings'),
      finishing('Refresh the timings'),
    ]),
  })
  await sendMessage(page, 'Fix the totals, then refresh the timings')
  await expect(latestCardOf(page)).toContainText('Ready for your review on pull request #1')
  await finished(page)
  return chatId
}

const cardsOf = (page: Page) => messageItemsOf(page).getByRole('region', { name: 'Quality gates' })
const latestCardOf = (page: Page) => cardsOf(page).last()
const continueSwitchOf = (card: Locator) => card.getByRole('switch', { name: 'Continue on its own' })
const chipOf = (page: Page, number: number, state: string) =>
  mainOf(page).getByRole('link', { name: `PR #${number} · ${state}` })
const afterMergePromptsOf = (page: Page) => messageContaining(page, 'was merged into')
const toolResultOf = async (page: Page, tool: string) => {
  const used = messageItemsOf(page)
    .getByRole('button', { name: new RegExp(`^Used ${tool}`) })
    .last()
  await used.click()
  return used.locator('xpath=..')
}
const topOf = async (locator: Locator) => {
  const box = await locator.boundingBox()
  if (!box) throw new Error('The element has no box')
  return box.y
}

test.describe('Continue after merge', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test("As a chat owner, I merge my agent's pull request after it named what is left, and the chat continues on its own on a new branch with a new pull request; the Changes tab shows the new branch's commits above the merged pull request, folded until I open it", {
    tag: ['@spec-63'],
  }, async ({ page, agentScript, workerStack }) => {
    const chatId = await gatedDevChat(page, workerStack, agentScript, {
      name: 'Totals then timings',
      remaining: 'Refresh the timings',
    })
    const card = latestCardOf(page)
    await expect(card).toContainText('After merge: Refresh the timings')
    await expect(continueSwitchOf(card)).toHaveAttribute('aria-checked', 'true')
    const firstBranch = await workingBranchOf(workerStack, chatId)

    await merge(workerStack, chatId)
    await expect(afterMergePromptsOf(page)).toHaveCount(1)
    await expect(afterMergePromptsOf(page).getByText('Quality gates', { exact: true })).toBeVisible()
    await expect(messageContaining(page, 'Continued.')).toHaveCount(1)
    await expect(cardsOf(page)).toHaveCount(2)
    await expect(latestCardOf(page)).toContainText('Ready for your review on pull request #2')
    await expect(latestCardOf(page)).not.toContainText('After merge')
    await expect(continueSwitchOf(latestCardOf(page))).toHaveAttribute('aria-checked', 'true')
    await expect(chipOf(page, 2, 'open')).toBeVisible()
    await expect(chipOf(page, 1, 'merged')).toHaveCount(0)
    expect(await workingBranchOf(workerStack, chatId)).not.toBe(firstBranch)

    await panelTabOf(page, 'Changes').click()
    const changes = tabPanelOf(page)
    const current = changes.getByRole('link', { name: '#2 Refresh the timings' })
    const newCommit = changes.getByRole('region', { name: /^Commit / }).filter({ hasText: 'Refresh the timings' })
    const earlier = changes.getByRole('region', { name: 'Pull request #1' })
    await expect(current).toBeVisible()
    await expect(newCommit).toHaveCount(1)
    await expect(earlier).toContainText('#1 Fix the totals')
    await expect(earlier).toContainText('Merged')
    await expect(earlier.getByRole('region', { name: /^Commit / })).toHaveCount(0)
    expect(await topOf(current)).toBeLessThan(await topOf(newCommit))
    expect(await topOf(newCommit)).toBeLessThan(await topOf(earlier))

    await earlier.getByRole('button', { name: 'Show its commits' }).click()
    await expect(earlier.getByRole('region', { name: /^Commit / }).filter({ hasText: 'Fix the totals' })).toHaveCount(1)
    await earlier.getByRole('button', { name: 'Hide its commits' }).click()
    await expect(earlier.getByRole('region', { name: /^Commit / })).toHaveCount(0)
  })

  test('As a chat owner, my agent cannot start a new branch while its pull request is open and says why; once I turn off Continue on its own, the merge leaves the chat quiet', {
    tag: ['@spec-63'],
  }, async ({ page, agentScript, workerStack }) => {
    const chatId = await gatedDevChat(page, workerStack, agentScript, {
      name: 'Quiet after merge',
      remaining: 'Refresh the timings',
    })
    await agentScript(chatId, { steps: [startingBranch], text: 'The pull request is still open.' })
    await sendMessage(page, 'Start the next branch now')
    await expect(messageContaining(page, 'The pull request is still open.')).toHaveCount(1)
    await finished(page)
    await expect(await toolResultOf(page, 'start_branch')).toContainText(
      'Pull request #1 is still open: start a new branch once it is merged or closed',
    )

    const card = latestCardOf(page)
    await continueSwitchOf(card).click()
    await expect(continueSwitchOf(card)).toHaveAttribute('aria-checked', 'false')
    await page.reload()
    await expect(continueSwitchOf(latestCardOf(page))).toHaveAttribute('aria-checked', 'false')

    await merge(workerStack, chatId)
    await expect(chipOf(page, 1, 'merged')).toBeVisible()
    await expect(afterMergePromptsOf(page)).toHaveCount(0)
    await expect(cardsOf(page)).toHaveCount(1)
  })

  test('As a chat owner, a pull request closed without merging leaves the chat quiet, even though my agent named what is left', {
    tag: ['@spec-63'],
  }, async ({ page, agentScript, workerStack }) => {
    const chatId = await gatedDevChat(page, workerStack, agentScript, {
      name: 'Closed unmerged',
      remaining: 'Refresh the timings',
    })
    const branch = await workingBranchOf(workerStack, chatId)
    const query = new URLSearchParams({ db: workerStack.databaseName, repository: 'acme/app', branch })
    const { headSha } = (await (await fetch(`${serverUrl}/test/github?${query}`)).json()) as { headSha: string }
    expect(
      await sendWebhook(workerStack, 'pull_request', {
        action: 'closed',
        pull_request: {
          number: 1,
          html_url: 'https://github.test/acme/app/pull/1',
          title: 'Fix the totals',
          state: 'closed',
          merged: false,
          head: { sha: headSha, ref: branch },
        },
      }),
    ).toBe(200)
    await expect(chipOf(page, 1, 'closed')).toBeVisible()
    await expect(afterMergePromptsOf(page)).toHaveCount(0)
    await expect(cardsOf(page)).toHaveCount(1)
  })

  test('As a chat owner, the chat stops continuing after the pull requests in a row that the rules allow, and says I can write to continue', {
    tag: ['@spec-63'],
  }, async ({ page, agentScript, workerStack }) => {
    const chatId = await gatedDevChat(page, workerStack, agentScript, {
      name: 'Capped continuations',
      remaining: 'Refresh the timings',
      continuations: 1,
    })
    await agentScript(chatId, {
      steps: [],
      text: 'Done.',
      whenPrompted: continuing([
        startingBranch,
        committing('// timings', 'Refresh the timings'),
        finishing('Refresh the timings', 'Clean up'),
      ]),
    })
    await merge(workerStack, chatId)
    await expect(latestCardOf(page)).toContainText('Ready for your review on pull request #2')
    await expect(latestCardOf(page)).toContainText('After merge: Clean up')
    await finished(page)

    await merge(workerStack, chatId)
    await expect(messageContaining(page, 'Stopped after 1 automatic run in a row: write to continue')).toHaveCount(1)
    await expect(afterMergePromptsOf(page)).toHaveCount(1)
    await expect(cardsOf(page)).toHaveCount(2)
  })

  test("As a prompter in someone else's dev chat, my prompt cannot start a new branch: only the owner's prompts do", {
    tag: ['@spec-63'],
  }, async ({ page, browser, agentScript, workerStack }) => {
    const chatId = await gatedDevChat(page, workerStack, agentScript, { name: 'Owner branches' })
    await merge(workerStack, chatId)
    await expect(chipOf(page, 1, 'merged')).toBeVisible()
    const bobPage = await openPrompterWithKey(browser, workerStack, chatId)
    await agentScript(chatId, { steps: [startingBranch], text: 'Only Alice can start one.' })
    await sendMessage(bobPage, 'Start the next branch')
    await expect(messageContaining(bobPage, 'Only Alice can start one.')).toHaveCount(1)
    await finished(bobPage)
    await expect(await toolResultOf(bobPage, 'start_branch')).toContainText(
      "Only Alice's prompts start a new branch in this chat",
    )
    await bobPage.context().close()
  })
})
