import { openPageAs } from '../stack'
import {
  answerNewAiChat,
  configureGitHubApp,
  expect,
  githubSectionOf,
  mainOf,
  newChatAnswerOf,
  newChatDialogOf,
  openSettings,
  sidebarOf,
  test,
} from './fixtures'

test.describe('GitHub setup', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test("As an admin, I connect GitHub in one click: GitHub creates the app with Spyria's permissions and events, I pick repositories, and Spyria shows the app connected (its status, no creation form until I ask to create a new App and none again once I cancel, the status on the settings card)", {
    tag: ['@spec-51'],
  }, async ({ page }) => {
    await sidebarOf(page).getByRole('link', { name: 'Workspace settings' }).click()
    const card = mainOf(page).getByRole('link', { name: 'GitHub', exact: true })
    await expect(card).toHaveAccessibleDescription('The GitHub App dev chats clone and push with')
    await card.click()
    const section = githubSectionOf(page)
    await expect(section.getByText('GitHub App connected')).toHaveCount(0)
    const creation = section.getByRole('form', { name: 'Create the GitHub App' })
    await expect(creation.getByRole('radio', { name: 'Private account' })).toBeChecked()
    await creation.getByRole('radio', { name: 'An organization' }).check()
    await creation.getByLabel('Organization login').fill('acme-corp')
    await creation.getByRole('button', { name: 'Create the GitHub App on GitHub' }).click()

    await expect(page.getByRole('heading', { name: 'Create GitHub App for acme-corp' })).toBeVisible()
    const manifest = JSON.parse((await page.locator('pre').textContent()) ?? '{}') as { name: string }
    await page.getByRole('button', { name: 'Create GitHub App' }).click()
    await expect(page.getByRole('heading', { name: `Install ${manifest.name}` })).toBeVisible()
    await page.getByRole('button', { name: 'Install' }).click()

    await expect(mainOf(page).getByRole('heading', { level: 1, name: 'GitHub' })).toBeVisible()
    const connected = section.getByRole('status').filter({ hasText: 'GitHub App connected' })
    await expect(connected).toBeVisible()
    await expect(creation).toHaveCount(0)
    await expect(section.getByRole('table', { name: 'Granted repositories' }).getByRole('rowheader')).toHaveText([
      'acme/appmain',
      'acme/docsmain',
    ])
    await expect(mainOf(page)).not.toContainText('PRIVATE KEY')
    await section.getByRole('button', { name: 'Actions for the GitHub App' }).click()
    await page.getByRole('menuitem', { name: 'Create a new App' }).click()
    await expect(creation.getByRole('button', { name: 'Create the GitHub App on GitHub' })).toBeVisible()
    await expect(section).toContainText('The new App replaces the connected one')
    await section.getByRole('button', { name: 'Cancel' }).click()
    await expect(creation).toHaveCount(0)
    await expect(section).not.toContainText('The new App replaces the connected one')
    await page.getByRole('link', { name: 'Back to Workspace settings' }).click()
    await expect(card).toHaveAccessibleDescription('The GitHub App dev chats clone and push with GitHub App connected')
  })

  test("As an admin, I choose to create the GitHub App manually and see how, with this workspace's webhook and callback URLs, folded until I open it; once saved, its private key and secrets show only as set, the granted repositories are listed, and Cancel folds the credentials again", {
    tag: ['@spec-51', '@spec-39'],
  }, async ({ page }) => {
    await openSettings(page, 'GitHub')
    const section = githubSectionOf(page)
    const appOrigin = new URL(page.url()).origin
    await expect(section.getByText('How to create the GitHub App')).toHaveCount(0)
    await expect(section.getByLabel('App id')).toHaveCount(0)
    await section.getByRole('button', { name: 'Create it manually' }).click()
    await expect(section.getByLabel('App id')).toBeVisible()
    await expect(section.getByText(`${appOrigin}/api/github/webhooks`, { exact: true })).toBeHidden()
    await section.getByText('How to create the GitHub App').click()
    for (const url of [appOrigin, `${appOrigin}/auth/github/callback`, `${appOrigin}/api/github/webhooks`])
      await expect(section.getByText(url, { exact: true })).toBeVisible()
    for (const name of ['Homepage URL', 'Callback URL', 'Webhook URL'])
      await expect(section.getByRole('button', { name: `Copy ${name}` })).toBeVisible()
    await expect(section).toContainText(
      'Repository permissions: Contents: Read and write, Pull requests: Read and write, Issues: Read-only, Checks: Read-only, Actions: Read-only, Metadata: Read-only, Workflows: Read and write.',
    )
    await expect(section).toContainText(
      'Subscribe to events: Pull request, Pull request review, Pull request review comment, Pull request review thread, Check suite, Check run.',
    )
    const app = await configureGitHubApp(page)
    await expect(section.getByRole('table', { name: 'Granted repositories' }).getByRole('rowheader')).toHaveText([
      'acme/appmain',
      'acme/docsmain',
    ])
    await page.reload()
    await section.getByRole('button', { name: 'Actions for the GitHub App' }).click()
    await page.getByRole('menuitem', { name: 'Edit credentials' }).click()
    for (const label of ['Private key', 'Client secret', 'Webhook secret']) {
      await expect(section.getByLabel(label)).toHaveValue('')
      await expect(section.getByLabel(label)).toHaveAttribute('placeholder', 'Set: enter a new value to replace it')
    }
    await expect(section.getByLabel('App id')).toHaveValue(app.appId ?? '')
    await expect(mainOf(page)).not.toContainText('PRIVATE KEY')
    await expect(section.getByText(`${appOrigin}/api/github/webhooks`, { exact: true })).toBeHidden()
    await section.getByText('How to create the GitHub App').click()
    await expect(section.getByText(`${appOrigin}/api/github/webhooks`, { exact: true })).toBeVisible()
    await section.getByRole('button', { name: 'Cancel' }).click()
    await expect(section.getByLabel('App id')).toHaveCount(0)
  })

  test('As an admin, I tick which roles may use each granted repository, and a member of a role I untick no longer finds that repository when starting a dev chat', {
    tag: ['@spec-51'],
  }, async ({ page, browser, workerStack }) => {
    await configureGitHubApp(page)
    const grid = githubSectionOf(page).getByRole('table', { name: 'Granted repositories' })
    const memberOnApp = grid.getByRole('checkbox', { name: 'acme/app for Member' })
    await expect(memberOnApp).toBeChecked()
    await expect(grid.getByRole('checkbox', { name: 'All repositories for Member' })).toBeChecked()
    await memberOnApp.click()
    await expect(memberOnApp).not.toBeChecked()
    await expect(grid.getByRole('checkbox', { name: 'All repositories for Member' })).not.toBeChecked()
    await expect(grid.getByRole('checkbox', { name: 'acme/app for Admin' })).toBeChecked()
    await page.reload()
    await expect(memberOnApp).not.toBeChecked()

    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await bobPage.getByRole('button', { name: 'New chat' }).click()
    const dialog = newChatDialogOf(bobPage)
    await answerNewAiChat(dialog, { needsGitHub: true })
    await expect(dialog.getByLabel('Repository').getByRole('option')).toHaveText(['Choose a repository', 'acme/docs'])
    await bobPage.context().close()
  })

  test('As a member without the Connect GitHub permission, I see no GitHub settings, and an AI chat without GitHub access asks me for no repository', {
    tag: ['@spec-39'],
  }, async ({ page, browser, workerStack }) => {
    await configureGitHubApp(page)
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await bobPage.goto('/w/workspace-acme/settings/github')
    await expect(mainOf(bobPage).getByText('Your workspace role does not give access to this page')).toBeVisible()
    await expect(githubSectionOf(bobPage)).toHaveCount(0)
    await bobPage.getByRole('button', { name: 'New chat' }).click()
    const dialog = newChatDialogOf(bobPage)
    await answerNewAiChat(dialog)
    await expect(dialog.getByLabel('Repository')).toHaveCount(0)
    await expect(dialog.getByLabel('Base branch')).toHaveCount(0)
    await bobPage.context().close()
  })

  test('As a member, without a GitHub App I see Connect GitHub instead of the pickers in an AI chat with GitHub access (a link if I can connect GitHub, text otherwise), and one without shows no repository', {
    tag: ['@spec-42'],
  }, async ({ page, browser, workerStack }) => {
    await page.getByRole('button', { name: 'New chat' }).click()
    const dialog = newChatDialogOf(page)
    await answerNewAiChat(dialog)
    await expect(dialog.getByLabel('Repository')).toHaveCount(0)
    await newChatAnswerOf(dialog, 'github', 'Yes').check()
    const connectLink = dialog.getByRole('link', { name: 'Connect GitHub in Workspace settings' })
    await expect(connectLink).toBeVisible()
    await expect(dialog.getByLabel('Repository')).toHaveCount(0)
    await expect(dialog.getByLabel('Base branch')).toHaveCount(0)
    await expect(dialog).not.toContainText('Loading…')
    await expect(dialog.getByRole('button', { name: 'Confirm' })).toBeDisabled()
    await connectLink.click()
    await expect(mainOf(page).getByRole('heading', { level: 1, name: 'GitHub' })).toBeVisible()
    await expect(githubSectionOf(page)).toBeVisible()

    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await bobPage.getByRole('button', { name: 'New chat' }).click()
    const bobDialog = newChatDialogOf(bobPage)
    await answerNewAiChat(bobDialog, { needsGitHub: true })
    await expect(bobDialog.getByText('Connect GitHub in Workspace settings')).toBeVisible()
    await expect(bobDialog.getByRole('link', { name: 'Connect GitHub in Workspace settings' })).toHaveCount(0)
    await bobPage.context().close()
  })
})
