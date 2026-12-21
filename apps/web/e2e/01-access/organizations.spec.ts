import { openPageAs } from '../stack'
import { billedViteUrl, e2eSetupToken, oneOrganizationViteUrl } from '../stack-ports'
import {
  creationFormOf,
  expect,
  menuItemNamesOf,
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

test.describe('One organization', () => {
  test.use({ baseURL: oneOrganizationViteUrl, signedInAs: null, runtimeHost: false, warmRuntimes: false })

  test('As the person installing Spyria for my organization, I create its workspace from the setup link; a workspace link or the setup link then creates no other, and says this Spyria serves one organization', {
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
      await creationFormOf(page).getByLabel('Workspace name').fill('Olive studio')
      await signInThroughPopup(
        page,
        () => creationFormOf(page).getByRole('button', { name: accountSignInLabel }).click(),
        'olive@example.com',
      )
      await expect(switcherOf(page)).toContainText('Olive studio')
    })

    await test.step('creating another free workspace with the same address is refused, and says when it is allowed again', async () => {
      const visitor = await openPageAs(browser, workerStack, null, billedViteUrl)
      await visitor.goto('/')
      await visitor.getByRole('button', { name: 'Create a free workspace' }).click()
      await creationFormOf(visitor).getByLabel('Workspace name').fill('Olive second studio')
      await signInThroughPopup(
        visitor,
        () => creationFormOf(visitor).getByRole('button', { name: accountSignInLabel }).click(),
        'olive@example.com',
      )
      await expect(visitor.getByText(freeWorkspaceAlreadyCreated)).toBeVisible()
      await visitor.context().close()
    })
  })
})
