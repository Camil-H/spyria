import { openPageAs } from '../stack'
import {
  addCredential,
  addKeyDialogOf,
  addLlmKey,
  addParticipant,
  agentReplyText,
  blockedNotice,
  composerOf,
  expect,
  llmSectionOf,
  mainOf,
  messageContaining,
  messageItemsOf,
  openChat,
  openProfile,
  type Page,
  sendButtonOf,
  sendMessage,
  test,
} from './fixtures'

const credentialRowOf = (page: Page, provider: string) =>
  llmSectionOf(page).getByRole('listitem').filter({ hasText: provider })
const newSecret = (prefix = 'fake-key') => `${prefix}-${crypto.randomUUID()}`

test.describe('LLM keys', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a member, I add an API key shown only by its last 4 characters, and the add form opens empty again', async ({
    page,
  }) => {
    await openProfile(page, 'LLM keys')

    await test.step('adds an API key, shows only its last 4 characters and opens the form empty again', async () => {
      await addCredential(page, { provider: 'OpenAI', secret: 'sk-test-1234567890' })
      await expect(credentialRowOf(page, 'OpenAI')).toHaveText('OpenAI••••7890Remove')
      await expect(addKeyDialogOf(page)).toHaveCount(0)
      await llmSectionOf(page).getByRole('button', { name: 'Add key' }).click()
      await expect(addKeyDialogOf(page).getByLabel('Provider')).toHaveValue('')
      await expect(addKeyDialogOf(page).getByLabel('Secret')).toHaveValue('')
      expect(await page.content()).not.toContain('sk-test-1234567890')
      const inputValues = await page
        .locator('input, textarea')
        .evaluateAll((fields) => fields.map((field) => (field as HTMLInputElement).value))
      expect(inputValues.join('|')).not.toContain('sk-test-1234567890')
    })

    await test.step('counts both keys on the profile card', async () => {
      await addKeyDialogOf(page).getByRole('button', { name: 'Cancel' }).click()
      await mainOf(page).getByRole('link', { name: 'Back to Profile' }).click()
      await expect(mainOf(page).getByRole('link', { name: 'LLM keys', exact: true })).toHaveAccessibleDescription(
        'Your own keys, used when you prompt 2 keys',
      )
    })
  })

  test('As a member, adding a key for a provider I already have warns me, then replaces my key', async ({ page }) => {
    await openProfile(page, 'LLM keys')
    await expect(credentialRowOf(page, 'Anthropic')).toHaveText('Anthropic••••a1b2Remove')
    await llmSectionOf(page).getByRole('button', { name: 'Add key' }).click()
    const dialog = addKeyDialogOf(page)
    const warning = dialog.getByText('This replaces your Anthropic key ••••a1b2: you can have one key per provider.')

    await dialog.getByLabel('Provider').selectOption({ label: 'OpenAI' })
    await expect(warning).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: 'Add', exact: true })).toBeVisible()

    await dialog.getByLabel('Provider').selectOption({ label: 'Anthropic' })
    await expect(warning).toBeVisible()
    await dialog.getByLabel('Secret').fill('sk-ant-replacement-9876')
    await dialog.getByRole('button', { name: 'Replace', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(credentialRowOf(page, 'Anthropic')).toHaveCount(1)
    await expect(credentialRowOf(page, 'Anthropic')).toHaveText('Anthropic••••9876Remove')
  })

  test('As a member, I see my key masked, and the form takes only a provider and a secret', async ({ page }) => {
    await openProfile(page, 'LLM keys')

    await test.step('shows the credential masked, without the full secret anywhere', async () => {
      await expect(credentialRowOf(page, 'Anthropic')).toHaveText('Anthropic••••a1b2Remove')
    })

    await test.step('has only the Provider and Secret fields: no Label, Kind or Credential kind switch', async () => {
      await llmSectionOf(page).getByRole('button', { name: 'Add key' }).click()
      for (const removedField of ['Label', 'Kind', 'Credential']) {
        await expect(addKeyDialogOf(page).getByLabel(removedField)).toHaveCount(0)
      }
      await expect(llmSectionOf(page).getByText(/Plan/)).toHaveCount(0)
    })

    await test.step('offers only the supported providers, and disables Add while the provider or the secret is blank', async () => {
      const providerField = addKeyDialogOf(page).getByLabel('Provider')
      await expect(providerField.getByRole('option')).toHaveText([
        'Choose a provider',
        'Anthropic',
        'OpenAI',
        'Google Gemini',
        'Mistral',
        'xAI',
        'DeepSeek',
        'Z.ai',
        'Meta',
        'OpenRouter',
        'TypeSafe',
      ])
      const addButton = addKeyDialogOf(page).getByRole('button', { name: 'Add', exact: true })
      await expect(addButton).toBeDisabled()
      await providerField.selectOption({ label: 'OpenAI' })
      await expect(addButton).toBeDisabled()
      await addKeyDialogOf(page).getByLabel('Secret').fill('sk-test-1234567890')
      await expect(addButton).toBeEnabled()
      await providerField.selectOption({ label: 'Choose a provider' })
      await expect(addButton).toBeDisabled()
    })

    await test.step('keeps the secret field a password input', async () => {
      await expect(addKeyDialogOf(page).getByLabel('Secret')).toHaveAttribute('type', 'password')
      await addKeyDialogOf(page).getByRole('button', { name: 'Cancel' }).click()
      await expect(addKeyDialogOf(page)).toHaveCount(0)
    })

    await test.step('keeps the credential when the removal is cancelled', async () => {
      await llmSectionOf(page).getByRole('button', { name: 'Remove Anthropic' }).click()
      await page.getByRole('dialog', { name: 'Remove LLM key' }).getByRole('button', { name: 'Cancel' }).click()
      await expect(page.getByRole('dialog', { name: 'Remove LLM key' })).toHaveCount(0)
      await expect(credentialRowOf(page, 'Anthropic')).toBeVisible()
    })
  })

  test('As a member, I remove my only key and cannot prompt in runtime chats until I add one, while channels still work', async ({
    page,
  }) => {
    await openProfile(page, 'LLM keys')

    await test.step('removes the credential after confirmation and shows the empty state', async () => {
      await llmSectionOf(page).getByRole('button', { name: 'Remove Anthropic' }).click()
      await expect(page.getByRole('dialog', { name: 'Remove LLM key' })).toContainText('Anthropic')
      await page.getByRole('dialog', { name: 'Remove LLM key' }).getByRole('button', { name: 'Remove' }).click()
      await expect(credentialRowOf(page, 'Anthropic')).toHaveCount(0)
      await expect(llmSectionOf(page)).toContainText('No LLM keys yet')
    })

    await test.step('blocks Send in a runtime chat without any credential but keeps drafting possible', async () => {
      await openChat(page, 'Research')
      await expect(mainOf(page)).toContainText(blockedNotice)
      await expect(mainOf(page).getByRole('link', { name: 'Open profile' })).toBeVisible()
      await composerOf(page).fill('Draft that cannot be sent')
      await expect(composerOf(page)).toHaveValue('Draft that cannot be sent')
      await expect(sendButtonOf(page)).toBeDisabled()
      await composerOf(page).press('ControlOrMeta+Enter')
      await expect(messageItemsOf(page)).toHaveCount(0)
    })

    await test.step('does not block channels', async () => {
      await openChat(page, 'Welcome')
      await expect(mainOf(page)).not.toContainText(blockedNotice)
      await composerOf(page).fill('Still works in a channel')
      await expect(sendButtonOf(page)).toBeEnabled()
      await composerOf(page).press('ControlOrMeta+Enter')
      await expect(messageItemsOf(page).last()).toContainText('Still works in a channel')
    })

    await test.step('follows the credentials without a reload and links to the profile', async () => {
      await openChat(page, 'Research')
      await composerOf(page).fill('Waiting for a key')
      await expect(sendButtonOf(page)).toBeDisabled()
      await mainOf(page).getByRole('link', { name: 'Open profile' }).click()
      await expect(mainOf(page).getByRole('heading', { level: 1, name: 'LLM keys' })).toBeVisible()
      await addCredential(page, { provider: 'OpenAI', secret: 'sk-test-1234567890' })
      await openChat(page, 'Research')
      await expect(mainOf(page)).not.toContainText(blockedNotice)
      await expect(composerOf(page)).toHaveValue('Waiting for a key')
      await expect(sendButtonOf(page)).toBeEnabled()
    })
  })

  test('As a member without a key, I cannot prompt until I add one, and then my prompt is answered', {
    tag: ['@spec-12'],
  }, async ({ browser, workerStack }) => {
    await addParticipant(workerStack, 'chat-research', 'member-bob', 'prompter')
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await test.step('a member without a key cannot prompt', async () => {
      await openChat(bobPage, 'Research')
      await expect(mainOf(bobPage)).toContainText(blockedNotice)
      await expect(sendButtonOf(bobPage)).toBeDisabled()
    })
    await addLlmKey(bobPage, 'Mistral', newSecret())
    await openChat(bobPage, 'Research')
    await sendMessage(bobPage, 'Bob prompts with his key')
    await expect(messageContaining(bobPage, agentReplyText)).toHaveCount(1)
    await bobPage.context().close()
  })
})
