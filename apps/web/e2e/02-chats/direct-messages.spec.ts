import { openPageAs } from '../stack'
import {
  chatLinkOf,
  chatMenuButtonOf,
  chatRowIn,
  expect,
  mainOf,
  messageContaining,
  openChat,
  type Page,
  panelOf,
  projectGroupOf,
  sendMessage,
  test,
} from './fixtures'

const profileOf = (page: Page, name: string) => page.getByRole('menu', { name })
const openProfile = async (page: Page, messageText: string, authorName: string) => {
  await messageContaining(page, messageText).getByRole('button', { name: authorName }).click()
  await expect(profileOf(page, authorName)).toBeVisible()
}

test.describe('Direct messages', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a member, I open a DM from the profile of a message author: it reaches only the two of us, under the other one’s name, and no AI chat starts from it, and it has no members panel; it sits under DM, which nothing moves it out of', {
    tag: ['@spec-65'],
  }, async ({ page, browser, workerStack }) => {
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await openChat(page, 'Welcome')
    await openProfile(page, 'Welcome to the team!', 'Bob')
    await expect(profileOf(page, 'Bob')).toContainText('DMs are private channels and can never be reached by agents.')
    await profileOf(page, 'Bob').getByRole('menuitem', { name: 'DM' }).click()
    await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Bob' })).toBeVisible()
    await expect(chatLinkOf(page, 'Bob')).toBeVisible()
    await expect(panelOf(page)).toHaveCount(0)
    await expect(chatRowIn(projectGroupOf(page, 'DM'), 'Bob')).toBeVisible()
    await expect(chatMenuButtonOf(page, 'Bob')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^(Show|Hide) panel/ })).toHaveCount(0)
    await sendMessage(page, 'Just between us')
    await expect(messageContaining(page, 'Just between us')).toHaveCount(1)
    await messageContaining(page, 'Just between us').hover()
    await expect(
      messageContaining(page, 'Just between us').getByRole('button', { name: 'Start AI chat from this message' }),
    ).toHaveCount(0)

    await openChat(bobPage, 'Alice')
    await chatMenuButtonOf(bobPage, 'Alice').click()
    await expect(bobPage.getByRole('menuitem')).toHaveText(['Leave direct message'])
    await bobPage.keyboard.press('Escape')
    await expect(messageContaining(bobPage, 'Just between us')).toHaveCount(1)
    await openProfile(bobPage, 'Just between us', 'Alice')
    await profileOf(bobPage, 'Alice').getByRole('menuitem', { name: 'DM' }).click()
    await expect(mainOf(bobPage).getByRole('heading', { level: 1, name: 'Alice' })).toBeVisible()
    await expect(chatLinkOf(bobPage, 'Alice')).toHaveCount(1)
    await bobPage.context().close()
  })

  test('As a member, my own profile offers no DM', { tag: ['@spec-65'] }, async ({ page }) => {
    await openChat(page, 'Welcome')
    await sendMessage(page, 'Hello all')
    await openProfile(page, 'Hello all', 'Alice')
    await expect(profileOf(page, 'Alice').getByRole('menuitem', { name: 'DM' })).toHaveCount(0)
  })
})
