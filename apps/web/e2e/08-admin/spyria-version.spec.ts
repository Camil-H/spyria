import { e2eNewerSpyriaVersion, e2eSpyriaVersion, expect, type Page, serverUrl, sidebarOf, test } from '../fixtures'

const running = e2eSpyriaVersion
const newer = e2eNewerSpyriaVersion

const versionOf = (page: Page) => sidebarOf(page).getByRole('region', { name: 'Spyria version' })
const setFakeUpgrader = async (state: object) => {
  const response = await fetch(`${serverUrl}/test/fake-upgrader`, { method: 'POST', body: JSON.stringify(state) })
  if (!response.ok) throw new Error(`The fake upgrader answered ${response.status}`)
}
const openUpgradeDialog = async (page: Page) => {
  await versionOf(page)
    .getByRole('button', { name: `Upgrade to ${newer}` })
    .click()
  return page.getByRole('dialog', { name: `Upgrade to ${newer}` })
}

test.describe('Spyria version', () => {
  test.describe.configure({ mode: 'serial' })
  test.afterEach(() => setFakeUpgrader({}))

  test('As an Admin, I see the version in the sidebar with the newer release, read what changed, start the upgrade, and see it running, then failing', {
    tag: ['@spec-61'],
  }, async ({ page }) => {
    await setFakeUpgrader({})
    await page.goto('/w/workspace-acme')
    const version = versionOf(page)
    await expect(version).toContainText(`Spyria ${running}`)
    const dialog = await openUpgradeDialog(page)
    await expect(dialog.getByRole('link', { name: `What changed in ${newer}` })).toHaveAttribute(
      'href',
      `https://github.com/Camil-H/spyria/releases/tag/v${newer}`,
    )
    await expect(dialog).toContainText(`It backs up its databases first, and goes back to ${running}`)
    await dialog.getByRole('button', { name: 'Upgrade', exact: true }).click()
    await expect(version.getByRole('status')).toContainText(`Upgrading to ${newer}`)
    await setFakeUpgrader({
      status: {
        state: 'failed',
        from: running,
        to: newer,
        message: 'Pulling the images failed',
        at: new Date().toISOString(),
      },
    })
    await expect(version.getByRole('button', { name: `Upgrade to ${newer}` })).toBeVisible({ timeout: 15_000 })
    await expect((await openUpgradeDialog(page)).getByRole('alert')).toContainText(
      `The upgrade to ${newer} did not finish, so Spyria ${running} runs. Pulling the images failed`,
    )
  })

  test('As an Admin, I see why the updater refused my upgrade, and can ask again', {
    tag: ['@spec-61'],
  }, async ({ page }) => {
    await setFakeUpgrader({ refusal: `The image is not signed by the Publish workflow of Spyria ${newer}` })
    await page.goto('/w/workspace-acme')
    const version = versionOf(page)
    await (await openUpgradeDialog(page)).getByRole('button', { name: 'Upgrade', exact: true }).click()
    await expect(version.getByRole('button', { name: `Upgrade to ${newer}` })).toBeVisible({ timeout: 15_000 })
    await expect((await openUpgradeDialog(page)).getByRole('alert')).toContainText(
      `The upgrade to ${newer} did not finish, so Spyria ${running} runs. The image is not signed by the Publish workflow of Spyria ${newer}`,
    )
  })

  test.describe('as a member', () => {
    test.use({ signedInAs: 'member-bob' })

    test('As a member who is not an Admin, I see the version in the sidebar but no upgrade', {
      tag: ['@spec-61'],
    }, async ({ page }) => {
      await page.goto('/w/workspace-acme')
      await expect(versionOf(page)).toContainText(`Spyria ${running}`)
      await expect(versionOf(page).getByRole('button')).toHaveCount(0)
    })
  })
})
