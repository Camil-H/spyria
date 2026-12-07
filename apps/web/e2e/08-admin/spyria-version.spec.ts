import { e2eNewerSpyriaVersion, e2eSpyriaVersion, expect, mainOf, type Page, serverUrl, test } from '../fixtures'

const running = e2eSpyriaVersion
const newer = e2eNewerSpyriaVersion

const versionSectionOf = (page: Page) => mainOf(page).getByRole('region', { name: 'Version' })
const setFakeUpgrader = async (state: object) => {
  const response = await fetch(`${serverUrl}/test/fake-upgrader`, { method: 'POST', body: JSON.stringify(state) })
  if (!response.ok) throw new Error(`The fake upgrader answered ${response.status}`)
}
const confirmUpgrade = async (page: Page) => {
  await versionSectionOf(page)
    .getByRole('button', { name: `Upgrade to ${newer}` })
    .click()
  const dialog = page.getByRole('dialog', { name: `Upgrade to ${newer}` })
  await expect(dialog).toContainText(`It backs up its databases first, and goes back to ${running}`)
  await dialog.getByRole('button', { name: 'Upgrade', exact: true }).click()
  return dialog
}

test.describe('Spyria version', () => {
  test.describe.configure({ mode: 'serial' })
  test.afterEach(() => setFakeUpgrader({}))

  test('As an Admin, I see the newer release with what changed, start the upgrade, and see it running, then failing', {
    tag: ['@spec-61'],
  }, async ({ page }) => {
    await setFakeUpgrader({})
    await page.goto('/w/workspace-acme/settings/spyria-version')
    const version = versionSectionOf(page)
    await expect(version).toContainText(`This Spyria runs ${running}.`)
    await expect(version).toContainText(`${newer} is available.`)
    await expect(version.getByRole('link', { name: 'What changed' })).toHaveAttribute(
      'href',
      `https://github.com/Camil-H/spyria/releases/tag/v${newer}`,
    )
    await confirmUpgrade(page)
    await expect(version.getByRole('status')).toContainText(`Upgrading to ${newer}`)
    await setFakeUpgrader({
      status: { state: 'failed', from: running, to: newer, message: 'Pulling the images failed', at: '' },
    })
    await expect(version.getByRole('alert')).toContainText(
      `The upgrade to ${newer} did not finish, so Spyria ${running} runs. Pulling the images failed`,
      { timeout: 15_000 },
    )
    await expect(version.getByRole('button', { name: `Upgrade to ${newer}` })).toBeVisible()
  })

  test('As an Admin, I see why the updater refused my upgrade, and nothing starts', {
    tag: ['@spec-61'],
  }, async ({ page }) => {
    await setFakeUpgrader({ refusal: `The image is not signed by the Publish workflow of Spyria ${newer}` })
    await page.goto('/w/workspace-acme/settings/spyria-version')
    const dialog = await confirmUpgrade(page)
    await expect(dialog.getByRole('alert')).toContainText(
      `The image is not signed by the Publish workflow of Spyria ${newer}`,
    )
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(versionSectionOf(page).getByRole('status')).toHaveCount(0)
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
