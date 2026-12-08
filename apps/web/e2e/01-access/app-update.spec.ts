import { expect, mainOf, type Page, sidebarOf, test } from '../fixtures'

const settingsChunk = '**/assets/SettingsRoute-*.js'
const shellChunk = '**/assets/Shell-*.js'

const countReloads = (page: Page) => {
  const reloads = { count: 0 }
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) reloads.count += 1
  })
  return reloads
}

test.describe('Upgrade', () => {
  test('As a member with a tab open across an upgrade, I keep working after one automatic reload', async ({ page }) => {
    await page.goto('/')
    await expect(sidebarOf(page).getByRole('link', { name: 'Workspace settings' })).toBeVisible()
    const reloads = countReloads(page)
    await page.route(settingsChunk, (route) =>
      reloads.count === 0 ? route.fulfill({ status: 404 }) : route.fallback(),
    )
    await sidebarOf(page).getByRole('link', { name: 'Workspace settings' }).click()
    await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Workspace settings' })).toBeVisible()
    expect(reloads.count).toBe(1)
  })

  test('As a member opening Spyria while it restarts, whose app files fail to load just after a reload, I am told to reload once it is back instead of waiting forever', async ({
    page,
  }) => {
    await page.goto('/')
    await expect(sidebarOf(page).getByRole('link', { name: 'Workspace settings' })).toBeVisible()
    await page.evaluate(() => sessionStorage.setItem('spyria.reloaded-after-upgrade-at', String(Date.now())))
    let isServerDown = true
    await page.route('**/auth/sessions', (route) =>
      isServerDown ? route.fulfill({ status: 503, body: 'Service unavailable' }) : route.fallback(),
    )
    await page.route(shellChunk, (route) => (isServerDown ? route.fulfill({ status: 503 }) : route.fallback()))
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Spyria is briefly unavailable' })).toBeVisible()

    isServerDown = false
    await expect(page.getByRole('heading', { name: 'Spyria was updated and could not finish loading' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Spyria is briefly unavailable' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Reload' }).click()
    await expect(sidebarOf(page).getByRole('link', { name: 'Workspace settings' })).toBeVisible()
  })

  test('As a member whose updated Spyria still cannot load, I am told to reload', async ({ page }) => {
    await page.goto('/')
    await expect(sidebarOf(page).getByRole('link', { name: 'Workspace settings' })).toBeVisible()
    await page.route(settingsChunk, (route) => route.fulfill({ status: 404 }))
    const reloads = countReloads(page)
    await sidebarOf(page).getByRole('link', { name: 'Workspace settings' }).click()
    await expect(page.getByRole('heading', { name: 'Spyria was updated and could not finish loading' })).toBeVisible()
    await expect(page.getByText('Reload the page.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Reload' })).toBeVisible()
    expect(reloads.count).toBe(1)
  })
})
