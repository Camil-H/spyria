import { addKeyDialogOf, expect, llmSectionOf, mainOf, openProfile, openSettings, type Page, test } from '../fixtures'

const providersOf = (page: Page) => mainOf(page).getByRole('region', { name: 'AI providers' })
const providerSwitchOf = (page: Page, name: string) => providersOf(page).getByRole('switch', { name, exact: true })

test.describe('AI providers', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a member who can manage AI providers, I turn a provider off, members can no longer pick it for a key, and turning every provider on brings it back and removes the button', {
    tag: ['@spec-42'],
  }, async ({ page }) => {
    await openSettings(page, 'AI providers')
    await expect(providersOf(page).getByRole('checkbox')).toHaveCount(0)
    await expect(providerSwitchOf(page, 'OpenAI')).toHaveAttribute('aria-checked', 'true')
    await providerSwitchOf(page, 'OpenAI').click()
    await expect(providerSwitchOf(page, 'OpenAI')).toHaveAttribute('aria-checked', 'false')
    await expect(providerSwitchOf(page, 'Mistral')).toHaveAttribute('aria-checked', 'true')
    await mainOf(page).getByRole('link', { name: 'Back to Workspace settings' }).click()
    await expect(mainOf(page).getByRole('link', { name: 'AI providers', exact: true })).toContainText(
      '9 allowed providers',
    )

    await openProfile(page, 'LLM keys')
    await llmSectionOf(page).getByRole('button', { name: 'Add key' }).click()
    const providerOptions = addKeyDialogOf(page).getByLabel('Provider').getByRole('option')
    await expect(providerOptions.filter({ hasText: 'Mistral' })).toHaveCount(1)
    await expect(providerOptions.filter({ hasText: 'OpenAI' })).toHaveCount(0)
    await addKeyDialogOf(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(addKeyDialogOf(page)).toHaveCount(0)

    await openSettings(page, 'AI providers')
    const everyProvider = providersOf(page).getByRole('button', { name: 'Turn every provider on' })
    await everyProvider.click()
    await expect(providerSwitchOf(page, 'OpenAI')).toHaveAttribute('aria-checked', 'true')
    await expect(providerSwitchOf(page, 'Mistral')).toHaveAttribute('aria-checked', 'true')
    await expect(everyProvider).toHaveCount(0)
    await mainOf(page).getByRole('link', { name: 'Back to Workspace settings' }).click()
    await expect(mainOf(page).getByRole('link', { name: 'AI providers', exact: true })).toContainText(
      'Every provider allowed',
    )
  })
})
