import { openPageAs } from '../stack'
import { e2eSetupToken, oneOrganizationViteUrl } from '../stack-ports'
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
