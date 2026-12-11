import { expect, mainOf, sidebarOf, test } from './fixtures'

test.describe('Appearance', () => {
  test.use({ runtimeHost: false, warmRuntimes: false })

  test('As a member, I switch the app to dark from my profile, it stays dark after a reload, and System follows my device again', {
    tag: ['@spec-05'],
  }, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await page.goto('/')
    await sidebarOf(page).getByRole('link', { name: 'Profile' }).click()
    const appearance = mainOf(page).getByRole('button', { name: /^Appearance: / })
    const backgroundOfPage = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    await expect(appearance).toHaveAccessibleName('Appearance: System')
    const lightBackground = await backgroundOfPage()

    await appearance.click()
    await expect(appearance).toHaveAccessibleName('Appearance: Light')
    expect(await backgroundOfPage()).toBe(lightBackground)
    await appearance.click()
    await expect(appearance).toHaveAccessibleName('Appearance: Dark')
    await expect.poll(backgroundOfPage).not.toBe(lightBackground)
    const darkBackground = await backgroundOfPage()

    await page.reload()
    await expect(appearance).toHaveAccessibleName('Appearance: Dark')
    expect(await backgroundOfPage()).toBe(darkBackground)

    await appearance.click()
    await expect(appearance).toHaveAccessibleName('Appearance: System')
    await expect.poll(backgroundOfPage).toBe(lightBackground)
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect.poll(backgroundOfPage).toBe(darkBackground)

    await appearance.click()
    await expect(appearance).toHaveAccessibleName('Appearance: Light')
    await expect.poll(backgroundOfPage).toBe(lightBackground)

    await page.evaluate(() => localStorage.setItem('spyria.color-mode', 'sepia'))
    await page.reload()
    await expect(appearance).toHaveAccessibleName('Appearance: System')
    expect(await page.evaluate(() => document.documentElement.dataset.colorMode)).toBe('system')
    expect(await backgroundOfPage()).toBe(darkBackground)
  })
})
