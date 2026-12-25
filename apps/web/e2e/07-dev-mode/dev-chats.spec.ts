import {
  answerNewAiChat,
  configureGitHubApp,
  expect,
  mainOf,
  messageContaining,
  newChatDialogOf,
  newDevChat,
  type Page,
  sendMessage,
  setSetupCommand,
  test,
  workingIndicatorOf,
} from './fixtures'

const workingDirectoryOf = (page: Page) =>
  mainOf(page).getByRole('img', { name: 'Working directory' }).locator('xpath=..')
const branchOf = (page: Page) => mainOf(page).getByRole('img', { name: 'Git branch' }).locator('xpath=..')
const openCommandStep = async (page: Page, command: string) => {
  const step = messageContaining(page, `$ ${command}`)
  await step.getByRole('button', { expanded: false }).click()
  return step
}

test.describe('Dev chats', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a member, I start a dev chat on a repository and a base branch I pick: it shows the repository and its own working branch, and the agent works on a clone', {
    tag: ['@spec-39', '@smoke'],
  }, async ({ page }) => {
    await configureGitHubApp(page)
    const chatId = await newDevChat(page, 'Fix totals', 'acme/app', 'release')
    const workingBranch = `spyria/fix-totals-${chatId.replace(/-/g, '').slice(0, 6)}`
    await expect(workingDirectoryOf(page)).toHaveText('acme/app')
    await expect(branchOf(page)).toHaveText(workingBranch)
    await sendMessage(page, 'stub:ls')
    await expect(messageContaining(page, 'only-in-acme-app.txt')).toHaveCount(1)
    await expect(workingIndicatorOf(page)).toHaveCount(0)
    await expect(branchOf(page)).toHaveText(workingBranch)
  })

  test('As a member, I fork my dev chat onto a new branch built on its own branch or on its base branch, or onto another branch of the repository that I pick, never its base branch', {
    tag: ['@spec-34', '@spec-39'],
  }, async ({ page }) => {
    await configureGitHubApp(page)
    const chatId = await newDevChat(page, 'Fix totals', 'acme/app')
    const workingBranch = `spyria/fix-totals-${chatId.replace(/-/g, '').slice(0, 6)}`
    const forkDialog = page.getByRole('dialog', { name: 'Fork into my session' })
    const startsFrom = forkDialog.getByRole('combobox', { name: 'Starts from' })
    const forked = async () => {
      await forkDialog.getByRole('button', { name: 'Fork', exact: true }).click()
      await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Fix totals (fork)' })).toBeVisible()
      const forkId = page.url().split('/').at(-1) ?? ''
      await expect(branchOf(page)).toHaveText(`spyria/fix-totals-fork-${forkId.replace(/-/g, '').slice(0, 6)}`)
    }
    const forkAgain = async () => {
      await mainOf(page).getByRole('link', { name: 'Forked from Fix totals' }).click()
      await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Fix totals', exact: true })).toBeVisible()
      await mainOf(page).getByRole('button', { name: 'Fork into my session' }).click()
    }

    await mainOf(page).getByRole('button', { name: 'Fork into my session' }).click()
    await expect(forkDialog.getByRole('radio', { name: 'New branch' })).toBeChecked()
    await expect(startsFrom).toHaveValue(workingBranch)
    const startOptions = startsFrom.getByRole('option')
    await expect(startOptions.nth(0)).toHaveText('main (base branch)')
    await expect(startOptions.nth(1)).toHaveText(`${workingBranch} (this chat's branch)`)
    await expect(startOptions.nth(2)).toHaveText('release')
    await forked()
    await forkAgain()
    await startsFrom.selectOption('main')
    await forked()
    await forkAgain()
    await forkDialog.getByRole('radio', { name: 'Use a branch' }).check()
    await expect(forkDialog.getByRole('combobox')).toHaveValue('release')
    await expect(forkDialog.getByRole('option', { name: 'main' })).toHaveCount(0)
    await forkDialog.getByRole('button', { name: 'Fork', exact: true }).click()
    await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Fix totals (fork)' })).toBeVisible()
    await expect(branchOf(page)).toHaveText('release')
  })

  test('As a member with access to a single repository, I find it already chosen with its default branch when I start a dev chat', {
    tag: ['@spec-39'],
  }, async ({ page }) => {
    await configureGitHubApp(page)
    await page.route('**/api/github/repositories', async (route) => {
      const response = await route.fetch()
      const { repositories } = (await response.json()) as { repositories: { fullName: string }[] }
      await route.fulfill({
        response,
        json: { repositories: repositories.filter(({ fullName }) => fullName === 'acme/app') },
      })
    })
    await page.getByRole('button', { name: 'New chat' }).click()
    const dialog = newChatDialogOf(page)
    await answerNewAiChat(dialog, { needsGitHub: true })
    await expect(dialog.getByLabel('Repository')).toHaveValue('acme/app')
    await expect(dialog.getByLabel('Base branch')).toHaveValue('main')
  })

  test('As a member, my first message waits for a slow setup command, whose output streams into its conversation step while the chat says it is setting up the repository; when it fails I see a notice with its last output lines, and the session still answers', {
    tag: ['@spec-40', '@spec-39', '@slow'],
  }, async ({ page }) => {
    await configureGitHubApp(page)
    await setSetupCommand(page, 'acme/docs', 'sh .spyria/setup.sh')
    await newDevChat(page, 'Docs setup', 'acme/docs')
    await sendMessage(page, 'stub:ls')
    const setup = await openCommandStep(page, 'sh .spyria/setup.sh')
    await expect(setup.locator('pre')).toContainText('installing the docs toolchain')
    await expect(page.getByRole('status', { name: 'Setting up the repository' })).toBeVisible()
    await expect(setup).not.toContainText('exit 127')
    await expect(messageContaining(page, 'files:.git,.spyria,README.md')).toHaveCount(0)
    await expect(setup.locator('pre')).toContainText('docs-tool: command not found')
    await expect(setup).toContainText('exit 127')
    await expect(page.getByRole('status', { name: 'Setting up the repository' })).toHaveCount(0)
    const notice = messageContaining(page, 'The setup command "sh .spyria/setup.sh" failed with exit code 127')
    await expect(notice).toHaveCount(1)
    await expect(notice).toContainText('docs-tool: command not found')
    await expect(messageContaining(page, 'files:.git,.spyria,README.md')).toHaveCount(1)
    await expect(workingIndicatorOf(page)).toHaveCount(0)
  })
})
