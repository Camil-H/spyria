import {
  agentReplyText,
  chatLinkOf,
  composerOf,
  expect,
  mainOf,
  messageContaining,
  questionOf,
  research,
  sidebarOf,
  machineTest as test,
  turnEnded,
  workingIndicatorOf,
} from '../04-agent/fixtures'
import { backToChats, openChatOnPhone, pageWidthOf, phoneWidth, sendOnPhone } from './fixtures'

test.describe('Phone', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a member on a phone, I open a chat from the chat list, prompt the agent, read its reply and go back to the list', {
    tag: ['@spec-62', '@smoke'],
  }, async ({ page }) => {
    await test.step('starts on the chat list, full width', async () => {
      await expect(sidebarOf(page)).toBeVisible()
      await expect(page.getByRole('main')).toBeHidden()
      expect(await pageWidthOf(page)).toBeLessThanOrEqual(phoneWidth)
    })

    await test.step('opens the chat in place of the list and prompts with the Send button', async () => {
      await openChatOnPhone(page, 'Research')
      expect(await composerOf(page).evaluate((composer) => getComputedStyle(composer).fontSize)).toBe('16px')
      await expect(composerOf(page)).not.toBeFocused()
      await sendOnPhone(page, 'Hello from my phone')
      await expect(messageContaining(page, agentReplyText)).toHaveCount(1)
      expect(await pageWidthOf(page)).toBeLessThanOrEqual(phoneWidth)
    })

    await test.step('goes back to the chat list', async () => {
      await backToChats(page)
      await expect(chatLinkOf(page, 'Research')).toBeVisible()
    })
  })

  test('As a prompter on a phone, the chat list tells me the agent waits for my answer, and the bar above the composer leads me to the question', {
    tag: ['@spec-62'],
  }, async ({ page }) => {
    await openChatOnPhone(page, 'Research')
    await sendOnPhone(page, 'stub:ask')
    await expect(questionOf(page)).toBeVisible()
    const waitingBar = mainOf(page).getByRole('link', { name: /The agent is waiting for your answer/ })
    await expect(waitingBar).toBeVisible()

    await test.step('says it in the chat list after I read the chat', async () => {
      await backToChats(page)
      await expect(chatLinkOf(page, 'Research')).toContainText('Needs an answer')
      await expect(
        chatLinkOf(page, 'Research').getByRole('img', { name: 'The agent is waiting for an answer' }),
      ).toBeVisible()
    })

    await test.step('leads to the question and answers it with a tap', async () => {
      await openChatOnPhone(page, 'Research')
      await waitingBar.tap()
      await expect(questionOf(page)).toBeInViewport()
      await questionOf(page).getByRole('radio', { name: 'SQLite', exact: true }).tap()
      await questionOf(page).getByRole('button', { name: 'Submit' }).tap()
      await turnEnded(page)
      await expect(questionOf(page)).toContainText('Answered by Alice')
      await expect(waitingBar).toHaveCount(0)
    })

    await test.step('no longer flags the chat once answered', async () => {
      await backToChats(page)
      await expect(chatLinkOf(page, 'Research')).not.toContainText('Needs an answer')
    })
  })

  test('As a prompter on a phone, I stop the agent’s turn', {
    tag: ['@spec-62'],
  }, async ({ page, agentScript }) => {
    await openChatOnPhone(page, 'Research')
    await agentScript(research, { steps: [{ command: 'sleep 30' }], text: 'Never shown.' })
    await sendOnPhone(page, 'Sleep for a while')
    await expect(messageContaining(page, 'sleep 30').getByRole('img', { name: 'Running' })).toBeVisible()
    await mainOf(page).getByRole('button', { name: 'Stop', exact: true }).tap()
    await expect(messageContaining(page, 'Stopped by Alice')).toHaveCount(1)
    await expect(workingIndicatorOf(page)).toHaveCount(0)
    await expect(mainOf(page)).not.toContainText('Never shown.')
  })

  test('As a member on a phone, I create a chat from the + button and open the chat’s members full screen', {
    tag: ['@spec-62'],
  }, async ({ page }) => {
    await test.step('creates a chat from the sheet of the + button', async () => {
      await sidebarOf(page).getByRole('button', { name: 'Create' }).tap()
      const sheet = page.getByRole('dialog', { name: 'Create' })
      await expect(sheet.getByRole('button', { name: /New project/ })).toBeVisible()
      await sheet.getByRole('button', { name: /New chat/ }).tap()
      await expect(page.getByRole('dialog', { name: 'Create' })).toHaveCount(0)
      const newChat = page.getByRole('dialog', { name: 'New chat' })
      await expect(newChat).toBeInViewport({ ratio: 1 })
      await newChat.getByRole('button', { name: 'Cancel' }).tap()
    })

    await test.step('opens the members of a chat full screen from the row under its header, and the phone’s back closes it', async () => {
      await openChatOnPhone(page, 'Research')
      await expect(page.getByRole('region', { name: 'Side panel' })).toHaveCount(0)
      await mainOf(page)
        .getByRole('button', { name: /Members/ })
        .tap()
      const screens = page.getByRole('dialog', { name: 'This chat' })
      await expect(screens.getByRole('button', { name: 'Changes' })).toHaveCount(0)
      await expect(screens.getByRole('button', { name: 'Browser' })).toHaveCount(0)
      await screens.getByRole('button', { name: 'Members' }).tap()
      const members = page.getByRole('region', { name: 'Members' })
      await expect(members).toBeVisible()
      await expect(members).toContainText('Alice')
      await page.goBack()
      await expect(members).toHaveCount(0)
      await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Research' })).toBeVisible()
    })

    await test.step('closes a screen with its back arrow without adding a step to the phone’s back', async () => {
      await mainOf(page)
        .getByRole('button', { name: /Members/ })
        .tap()
      await page.getByRole('dialog', { name: 'This chat' }).getByRole('button', { name: 'Members' }).tap()
      const members = page.getByRole('region', { name: 'Members' })
      await members.getByRole('button', { name: 'Back to the chat' }).tap()
      await expect(members).toHaveCount(0)
      await page.goBack()
      await expect(sidebarOf(page)).toBeVisible()
    })
  })
})
