import { openPageAs } from '../stack'
import {
  addParticipant,
  appEdit,
  configureGitHubApp,
  connectGitHub,
  devChatWithCommit,
  diffOf,
  expect,
  messageContaining,
  openChat,
  type Page,
  panelTabOf,
  runAgent,
  serverUrl,
  tabPanelOf,
  test,
  toastOf,
} from './fixtures'

const toastShownMilliseconds = 5000
const statusLineOf = (page: Page) => tabPanelOf(page).getByRole('region', { name: 'Branch status' })
const headerButtonOf = (page: Page, name: string) => tabPanelOf(page).getByRole('button', { name, exact: true })
const commitsOf = (page: Page) => tabPanelOf(page).getByRole('region', { name: /^Commit [0-9a-f]{7}$/ })

const newBaseBranch = async () => {
  const branch = `e2e-base-${crypto.randomUUID().slice(0, 8)}`
  await commitToBase(branch, { [`docs/${branch}.md`]: 'base\n' }, 'Start the base')
  return branch
}
const commitToBase = (branch: string, files: Record<string, string>, message: string) =>
  fetch(`${serverUrl}/test/github-commit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository: 'acme/app', branch, files, message }),
  })

test.describe('Branch actions', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a chat owner, I see the agent’s commits under my name in Changes, and the status line follows its push and its next commit', {
    tag: ['@spec-43', '@smoke'],
  }, async ({ page, agentScript }) => {
    await configureGitHubApp(page)
    await connectGitHub(page)
    const chatId = await devChatWithCommit(
      page,
      agentScript,
      'Commit totals',
      'main',
      "git add -A && git commit -qm 'Fix the totals'",
    )
    const statusLine = statusLineOf(page)
    const commits = commitsOf(page)
    await expect(statusLine).toContainText(/spyria\/commit-totals-\w+ → main/)
    await expect(statusLine).toContainText('1 ahead of main')
    await expect(statusLine).toContainText('No uncommitted files')
    await expect(commits).toHaveCount(1)
    await expect(commits.first()).toContainText('Fix the totals')
    await expect(commits.first()).toContainText(/alice-martin · \d\d:\d\d/)

    await runAgent(page, agentScript, chatId, [{ tool: 'push_branch' }], 'Pushed the branch.')
    await headerButtonOf(page, 'Refresh').click()
    await expect(statusLine).toContainText('Pushed branch up to date')
    await expect(statusLine).toContainText('Last push')
    await runAgent(page, agentScript, chatId, [appEdit(2, 3)], 'Raised the total.')
    await expect(statusLine).toContainText('1 file uncommitted')

    await runAgent(
      page,
      agentScript,
      chatId,
      [{ command: "git add -A && git commit -qm 'Raise the total'" }],
      'Committed the total.',
    )
    await expect(statusLine).toContainText('No uncommitted files')
    await expect(statusLine).toContainText('1 ahead of the pushed branch')
    await expect(statusLine).toContainText('2 ahead of main')
    await expect(commits).toHaveCount(2)
    await expect(commits.first()).toContainText('Raise the total')
    await expect(commits.first()).toContainText(/alice-martin · \d\d:\d\d/)
  })

  test('As a chat owner, I see a toast confirm Refresh that fades on its own unless I hover it, and a refused Update from base stays until I dismiss it', {
    tag: ['@spec-43'],
  }, async ({ page, agentScript }) => {
    await configureGitHubApp(page)
    const chatId = await devChatWithCommit(page, agentScript, 'Toast totals')
    await headerButtonOf(page, 'Refresh').click()
    const refreshed = toastOf(page).getByRole('status').filter({ hasText: 'Changes refreshed' })
    await refreshed.hover()
    await page.waitForTimeout(toastShownMilliseconds + 1000)
    await expect(refreshed).toBeVisible()
    await page.mouse.move(0, 0)
    await expect(refreshed).toHaveCount(0, { timeout: 10_000 })

    await runAgent(page, agentScript, chatId, [appEdit(2, 3)], 'Raised the total.')
    await headerButtonOf(page, 'Update from base').click()
    const refusal = toastOf(page).getByRole('alert')
    await expect(refusal).toHaveText('Commit the uncommitted changes before updating from base')
    await refusal.getByRole('button', { name: 'Dismiss' }).click()
    await expect(refusal).toHaveCount(0)
  })

  test('As a chat owner, I merge a new base commit with Update from base: the status line counts the merge, Changes lists the clean merge without files and Files shows the base’s new file', {
    tag: ['@spec-43'],
  }, async ({ page, agentScript }) => {
    await configureGitHubApp(page)
    const baseBranch = await newBaseBranch()
    await devChatWithCommit(page, agentScript, 'Update totals', baseBranch)
    const statusLine = statusLineOf(page)
    await expect(statusLine).toContainText(`1 ahead of ${baseBranch}`)
    await commitToBase(baseBranch, { 'docs/from-base.md': 'from base\n' }, 'Add the base docs')

    await headerButtonOf(page, 'Update from base').click()
    await expect(
      toastOf(page)
        .getByRole('status')
        .filter({ hasText: `Merged ${baseBranch}` }),
    ).toBeVisible()
    await expect(statusLine).toContainText(`2 ahead of ${baseBranch}`)
    await expect(statusLine).not.toContainText('behind')
    await expect(tabPanelOf(page).getByRole('region', { name: 'Changes in docs/from-base.md' })).toHaveCount(0)
    const merge = commitsOf(page).first()
    await expect(merge).toContainText(new RegExp(`Merge branch '${baseBranch}' into spyria/update-totals-`))
    await panelTabOf(page, 'Files').click()
    await tabPanelOf(page).getByRole('button', { name: /^docs/ }).click()
    await expect(tabPanelOf(page).getByRole('button', { name: /^from-base\.md/ })).toBeVisible()
  })

  test('As a chat owner, I see Update from base report a conflict with a clean working copy, and Ask the agent to resolve conflicts prompts it as me with the files', {
    tag: ['@spec-43'],
  }, async ({ page, agentScript }) => {
    await configureGitHubApp(page)
    const baseBranch = await newBaseBranch()
    const chatId = await devChatWithCommit(page, agentScript, 'Conflicting totals', baseBranch)
    await commitToBase(baseBranch, { 'src/app.ts': 'export const total = 3\n' }, 'Raise the total on the base')

    await headerButtonOf(page, 'Update from base').click()
    await expect(tabPanelOf(page).getByRole('alert')).toHaveText(
      `Updating from ${baseBranch} conflicts in src/app.ts; the merge was aborted`,
    )
    const statusLine = statusLineOf(page)
    await expect(statusLine).toContainText('No uncommitted files')
    await expect(statusLine).toContainText(`1 behind ${baseBranch}`)

    await agentScript(chatId, { steps: [], text: 'Resolved the conflicts.' })
    await tabPanelOf(page).getByRole('button', { name: 'Ask the agent to resolve conflicts' }).click()
    const prompt = messageContaining(page, `Merge the latest ${baseBranch} (fetched as refs/spyria/base)`)
    await expect(prompt).toHaveCount(1)
    await expect(prompt).toContainText('Alice')
    await expect(prompt.getByRole('listitem')).toHaveText(['src/app.ts'])
    await expect(messageContaining(page, 'Resolved the conflicts.')).toHaveCount(1)
    await expect(toastOf(page).getByRole('status').filter({ hasText: 'Asked the agent' })).toBeVisible()
  })

  test('As a prompter, I see the status line and the diff but no Update from base', {
    tag: ['@spec-43'],
  }, async ({ page, browser, agentScript, workerStack }) => {
    await configureGitHubApp(page)
    const chatId = await devChatWithCommit(page, agentScript, 'Prompter totals')
    await expect(headerButtonOf(page, 'Update from base')).toBeVisible()
    await addParticipant(workerStack, chatId, 'member-bob', 'prompter')
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await openChat(bobPage, 'Prompter totals')
    await panelTabOf(bobPage, 'Changes').click()
    await expect(statusLineOf(bobPage)).toContainText('1 ahead of main')
    await expect(diffOf(bobPage, 'src/app.ts')).toBeVisible()
    await expect(headerButtonOf(bobPage, 'Update from base')).toHaveCount(0)
    await expect(headerButtonOf(bobPage, 'Refresh')).toBeVisible()
  })
})
