import { openPageAs } from '../stack'
import { billedViteUrl, e2eSetupToken, oneOrganizationViteUrl } from '../stack-ports'
import {
  continueWith,
  creationFormOf,
  expect,
  mainOf,
  menuItemNamesOf,
  openSettings,
  type Page,
  signInThroughPopup,
  switcherOf,
  test,
  workspaceLinkOf,
} from './fixtures'

const accountSignInLabel = 'Continue with single sign-on'
const oneOrganizationNotice =
  'This Spyria serves one organization, which has its workspace already: ask one of its Admins to invite you'
const freeWorkspaceAlreadyCreated =
  'This address already created a workspace on the free plan. Once that workspace is on Team, or has been erased, this address can create another.'
const noWorkspaceFreeNotice =
  'No workspace has invited this address yet. Create your own free workspace, or ask an Admin of an existing one to invite this address.'
const termsAcceptance = 'I accept the Terms of Service and the Privacy Policy'
const termsNotAccepted = 'Accept the Terms of Service and the Privacy Policy to create your workspace.'

const createFreeWorkspace = async (page: Page, name: string, email: string) => {
  await creationFormOf(page).getByLabel('Workspace name').fill(name)
  await creationFormOf(page).getByRole('checkbox', { name: termsAcceptance }).check()
  await signInThroughPopup(
    page,
    () => creationFormOf(page).getByRole('button', { name: accountSignInLabel }).click(),
    email,
  )
}

test.describe('One organization', () => {
  test.use({ baseURL: oneOrganizationViteUrl, signedInAs: null, runtimeHost: false, warmRuntimes: false })

  test('As the person installing Spyria for my organization, I create its workspace from the setup link; a workspace link or the setup link then creates no other, and says this Spyria serves one organization, while /start says it offers no free workspace', {
    tag: ['@spec-51', '@spec-53'],
  }, async ({ page, browser, workerStack }) => {
    await workerStack.removeAllWorkspaces()

    await test.step('the setup link offers the creation of the first workspace, which I join as its Admin', async () => {
      await page.goto(`/?setup=${e2eSetupToken}`)
      await expect(page.getByText('No workspace exists on this Spyria yet. You become its Admin.')).toBeVisible()
      await creationFormOf(page).getByLabel('Workspace name').fill('Umbrella')
      await signInThroughPopup(
        page,
        () => creationFormOf(page).getByRole('button', { name: accountSignInLabel }).click(),
        'alice@example.com',
      )
      await expect(switcherOf(page)).toContainText('Umbrella')
      expect(await menuItemNamesOf(page)).toEqual(['Umbrella', 'Log out of Umbrella'])
    })

    await test.step('a visitor with a workspace link or the setup link sees the usual sign-in and why no workspace is created', async () => {
      const visitor = await openPageAs(browser, workerStack, null, oneOrganizationViteUrl)
      for (const setup of [workspaceLinkOf(), e2eSetupToken]) {
        await visitor.goto(`/?setup=${setup}`)
        await expect(visitor.getByRole('heading', { name: 'Sign in to Spyria' })).toBeVisible()
        await expect(visitor.getByText(oneOrganizationNotice)).toBeVisible()
        await expect(creationFormOf(visitor)).toHaveCount(0)
      }
      await visitor.context().close()
    })

    await test.step('a visitor following a sign-up link to /start is told this Spyria offers no free workspace, and can still sign in', async () => {
      const visitor = await openPageAs(browser, workerStack, null, oneOrganizationViteUrl)
      await visitor.goto('/start')
      await expect(
        visitor.getByRole('heading', { name: 'This Spyria does not offer free workspaces yet' }),
      ).toBeVisible()
      await expect(visitor.getByRole('form', { name: 'Sign in' })).toHaveCount(0)
      await visitor.getByRole('button', { name: 'Sign in' }).click()
      await expect(visitor.getByRole('heading', { name: 'Sign in to Spyria' })).toBeVisible()
      await visitor.context().close()
    })
  })
})

test.describe('Free workspaces', () => {
  test.use({ baseURL: billedViteUrl, signedInAs: null, runtimeHost: false, warmRuntimes: false })

  test('As a new visitor, I create a free workspace; a second one with the same address is refused with the reason', {
    tag: ['@spec-53'],
  }, async ({ page, browser, workerStack }) => {
    await test.step('the sign-in screen offers a free workspace, which I create and join as its Admin', async () => {
      await page.goto('/')
      await page.getByRole('button', { name: 'Create a free workspace' }).click()
      await expect(page.getByText('Your workspace starts on the free plan. You become its Admin.')).toBeVisible()
      await expect(page.getByRole('button', { name: "Use your organization's provider instead" })).toHaveCount(0)
      await createFreeWorkspace(page, 'Olive studio', 'olive@example.com')
      await expect(switcherOf(page)).toContainText('Olive studio')
    })

    await test.step('creating another free workspace with the same address is refused, and says when it is allowed again', async () => {
      const visitor = await openPageAs(browser, workerStack, null, billedViteUrl)
      await visitor.goto('/')
      await visitor.getByRole('button', { name: 'Create a free workspace' }).click()
      await createFreeWorkspace(visitor, 'Olive second studio', 'olive@example.com')
      await expect(visitor.getByText(freeWorkspaceAlreadyCreated)).toBeVisible()
      await visitor.context().close()
    })
  })

  test('As a new visitor who signs in before having a workspace, I am offered a free one, can go back from its form, and can sign in with another account', {
    tag: ['@spec-53'],
  }, async ({ page }) => {
    await page.goto('/')
    await signInThroughPopup(page, () => continueWith(page, 'olive@example.com'), 'olive@example.com')
    await expect(page.getByRole('heading', { name: 'You have no workspace yet' })).toBeVisible()
    await expect(page.getByText(noWorkspaceFreeNotice)).toBeVisible()

    await page.getByRole('button', { name: 'Create a free workspace' }).click()
    await expect(creationFormOf(page)).toBeVisible()
    await creationFormOf(page).getByRole('button', { name: 'Back' }).click()
    await expect(page.getByRole('heading', { name: 'You have no workspace yet' })).toBeVisible()

    await page.getByRole('button', { name: 'Sign in with another account' }).click()
    await expect(page.getByRole('heading', { name: 'Sign in to Spyria' })).toBeVisible()
    await expect(page.getByRole('form', { name: 'Sign in' }).getByRole('textbox', { name: 'Email' })).toBeVisible()

    await page.getByRole('button', { name: 'Create a free workspace' }).click()
    await createFreeWorkspace(page, 'Olive studio', 'olive@example.com')
    await expect(switcherOf(page)).toContainText('Olive studio')
  })

  test('As a visitor, I start free from /start, accept the terms and land in my Starter workspace as its Admin', {
    tag: ['@spec-53'],
  }, async ({ page }) => {
    await page.goto('/start')
    await expect(page.getByText('Your workspace starts on the free plan. You become its Admin.')).toBeVisible()
    await expect(creationFormOf(page).getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      'https://example.com/terms',
    )
    await expect(creationFormOf(page).getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      'https://example.com/privacy',
    )
    await createFreeWorkspace(page, 'Olive studio', 'olive@example.com')
    await expect(switcherOf(page)).toContainText('Olive studio')
    await expect(page).toHaveURL(/\/w\/[^/]+$/)
    await openSettings(page, 'Plan and billing')
    await expect(mainOf(page).getByRole('region', { name: 'Starter', exact: true })).toHaveAttribute(
      'aria-current',
      'true',
    )
  })

  test('As a visitor, I start from /start?plan=team and land in my new workspace with the Team offer in front', {
    tag: ['@spec-53'],
  }, async ({ page }) => {
    await page.goto('/start?plan=team')
    await expect(
      page.getByText(
        'Your workspace starts on the free plan, then shows you the Team plan to upgrade to. You become its Admin.',
      ),
    ).toBeVisible()
    await createFreeWorkspace(page, 'Olive studio', 'olive@example.com')
    await expect(switcherOf(page)).toContainText('Olive studio')
    await expect(page).toHaveURL(/\/w\/[^/]+\/settings\/billing$/)
    await expect(mainOf(page).getByRole('region', { name: 'Starter', exact: true })).toHaveAttribute(
      'aria-current',
      'true',
    )
    await expect(mainOf(page).getByRole('button', { name: 'Upgrade to Team' })).toBeVisible()
  })

  test('As a visitor, I cannot create a workspace without accepting the terms', {
    tag: ['@spec-53'],
  }, async ({ page }) => {
    let popups = 0
    page.on('popup', () => popups++)
    await page.goto('/start')
    await creationFormOf(page).getByLabel('Workspace name').fill('Sam studio')
    await creationFormOf(page).getByRole('button', { name: accountSignInLabel }).click()
    await expect(page.getByText(termsNotAccepted)).toBeVisible()
    await expect(creationFormOf(page)).toBeVisible()
    expect(popups).toBe(0)
  })

  test('As someone whose address already holds a free workspace, /start tells me so and lets me open it', {
    tag: ['@spec-53'],
  }, async ({ page, browser, workerStack }) => {
    await test.step('I create my free workspace from /start', async () => {
      await page.goto('/start')
      await createFreeWorkspace(page, 'Olive studio', 'olive@example.com')
      await expect(switcherOf(page)).toContainText('Olive studio')
    })

    await test.step('signed in, /start first offers the workspace I am in, and creates another only if I ask', async () => {
      await page.goto('/start')
      await expect(page.getByRole('heading', { name: 'You are already signed in' })).toBeVisible()
      await expect(creationFormOf(page)).toBeHidden()
      await page.getByRole('button', { name: 'Create another workspace' }).click()
      await expect(creationFormOf(page)).toBeVisible()
      await creationFormOf(page).getByRole('button', { name: 'Back' }).click()
      await page.getByRole('button', { name: 'Open your workspace' }).click()
      await expect(switcherOf(page)).toContainText('Olive studio')
      await expect(page).toHaveURL(/\/w\/[^/]+$/)
    })

    await test.step('starting again with the same address says why, and opens the workspace I have', async () => {
      const visitor = await openPageAs(browser, workerStack, null, billedViteUrl)
      await visitor.goto('/start')
      await createFreeWorkspace(visitor, 'Olive second studio', 'olive@example.com')
      await expect(visitor.getByText(freeWorkspaceAlreadyCreated)).toBeVisible()
      await visitor.getByRole('button', { name: 'Open your workspace' }).click()
      await expect(switcherOf(visitor)).toContainText('Olive studio')
      await expect(switcherOf(visitor)).not.toContainText('Olive second studio')
      await visitor.context().close()
    })
  })
})
