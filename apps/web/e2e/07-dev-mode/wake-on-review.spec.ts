import type { WorkerStack } from '../stack'
import {
  type AgentScript,
  configureGitHubApp,
  connectGitHub,
  expect,
  finished,
  type Locator,
  messageContaining,
  messageItemsOf,
  newDevChat,
  type Page,
  sendMessage,
  sendWebhook,
  serverUrl,
  test,
} from './fixtures'

test.describe.configure({ mode: 'default' })

const committing = (line: string, subject: string) => ({
  command: `echo '${line}' >> src/app.ts && git -c user.name='Pi Agent' -c user.email=agent@example.com commit -qam '${subject}'`,
})
const finishing = (title: string) => ({
  tool: 'finish_work',
  arguments: { title, body: `${title}, tested by hand` },
})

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
const review = async (workerStack: WorkerStack, chatId: string, submitted: { state: string; body: string }) => {
  const reviewed = await fetch(`${serverUrl}/test/github-review`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repository: 'acme/app',
      branch: await workingBranchOf(workerStack, chatId),
      author: 'rita-reviewer',
      comments: [],
      ...submitted,
    }),
  })
  expect(await sendWebhook(workerStack, 'pull_request_review', await reviewed.json())).toBe(200)
}
const reviewedDevChat = async (page: Page, workerStack: WorkerStack, agentScript: AgentScript, name: string) => {
  const rules = {
    repository: 'acme/app',
    isOn: true,
    timeLimitMinutes: 240,
    costLimitMicros: null,
    steps: [{ kind: 'pull_request' }],
  }
  await workerStack.database.$client`
    update workspaces set dev_loop = ${JSON.stringify({ rules: [rules] })}::jsonb where workspace_id = 'workspace-acme'`
  await configureGitHubApp(page)
  await connectGitHub(page)
  const chatId = await newDevChat(page, name, 'acme/app', await newBaseBranch())
  await agentScript(chatId, {
    steps: [committing('// totals', 'Fix the totals'), finishing('Fix the totals')],
    text: 'Done.',
    whenPrompted: [
      {
        includes: 'requested changes on pull request',
        script: {
          steps: [committing('// renamed', 'Rename the total'), finishing('Fix the totals')],
          text: 'Addressed.',
        },
      },
    ],
  })
  await sendMessage(page, 'Fix the totals')
  await expect(latestCardOf(page)).toContainText('Ready for your review on pull request #1')
  await finished(page)
  return chatId
}

const cardsOf = (page: Page) => messageItemsOf(page).getByRole('region', { name: 'Quality gates' })
const latestCardOf = (page: Page) => cardsOf(page).last()
const continueSwitchOf = (card: Locator) => card.getByRole('switch', { name: 'Continue on its own' })
const reviewPromptsOf = (page: Page) => messageContaining(page, 'requested changes on pull request #1')

test.describe('Wake on review', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test("As a chat owner, a teammate's Request changes review on my agent's pull request is addressed on its own, and the gates run again on the same pull request", {
    tag: ['@spec-64'],
  }, async ({ page, agentScript, workerStack }) => {
    const chatId = await reviewedDevChat(page, workerStack, agentScript, 'Reviewed totals')
    await expect(continueSwitchOf(latestCardOf(page))).toHaveAttribute('aria-checked', 'true')

    await review(workerStack, chatId, { state: 'CHANGES_REQUESTED', body: 'Rename the total before merging.' })
    await expect(reviewPromptsOf(page)).toHaveCount(1)
    await expect(reviewPromptsOf(page).getByText('Quality gates', { exact: true })).toBeVisible()
    await expect(reviewPromptsOf(page)).toContainText('Rename the total before merging.')
    await expect(messageContaining(page, 'Addressed.')).toHaveCount(1)
    await expect(cardsOf(page)).toHaveCount(2)
    await expect(latestCardOf(page)).toContainText('Ready for your review on pull request #1')
    await finished(page)
  })

  test("As a chat owner, an approval of my agent's pull request leaves the chat quiet", {
    tag: ['@spec-64'],
  }, async ({ page, agentScript, workerStack }) => {
    const chatId = await reviewedDevChat(page, workerStack, agentScript, 'Approved totals')
    await review(workerStack, chatId, { state: 'APPROVED', body: 'Looks good.' })
    await expect(messageItemsOf(page).getByRole('region', { name: 'Pull request #1' })).toContainText('Approved')
    await finished(page)
    await expect(reviewPromptsOf(page)).toHaveCount(0)
    await expect(cardsOf(page)).toHaveCount(1)
  })
})
