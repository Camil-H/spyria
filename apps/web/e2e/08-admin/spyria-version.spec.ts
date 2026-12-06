import { expect, mainOf, test } from '../fixtures'

test.describe('Spyria version', () => {
  test('As an Admin, I see which version of Spyria every workspace here runs, with no upgrade offered when no newer release is known', {
    tag: ['@spec-61'],
  }, async ({ page }) => {
    await page.goto('/w/workspace-acme/settings/spyria-version')
    const version = mainOf(page).getByRole('region', { name: 'Version' })
    await expect(version).toContainText('This Spyria runs e2e.')
    await expect(version.getByRole('button', { name: /^Upgrade/ })).toHaveCount(0)
  })

  test.describe('as a member', () => {
    test.use({ signedInAs: 'member-bob' })

    test('As a member who is not an Admin, I see no Spyria version card and its page refuses me', {
      tag: ['@spec-61'],
    }, async ({ page }) => {
      await page.goto('/w/workspace-acme/settings')
      await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Workspace settings' })).toBeVisible()
      await expect(mainOf(page).getByRole('link', { name: 'Spyria version' })).toHaveCount(0)
      await page.goto('/w/workspace-acme/settings/spyria-version')
      await expect(mainOf(page)).toContainText('Your workspace role does not give access to this page')
    })
  })
})
