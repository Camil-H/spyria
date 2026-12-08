import { openPageAs } from '../stack'
import {
  alicesWelcomeMessage,
  expect,
  mainOf,
  messageActionOf,
  messageContaining,
  numberedMessages,
  openChat,
  openWelcome,
  type Page,
  postMessages,
  repliesOf,
  replyInThread,
  test,
  threadToggleOf,
} from './fixtures'

const copiedLinkTo = async (page: Page, message: ReturnType<typeof messageContaining>) => {
  await (await messageActionOf(message, 'Copy link to message')).click()
  await expect(await messageActionOf(message, 'Link copied')).toBeVisible()
  return page.evaluate(() => navigator.clipboard.readText())
}

test.describe('Links to messages', () => {
  test.beforeEach(async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/')
  })

  test('As a member, I copy a link to a message and opening it brings me to that message, marked, after many later ones', {
    tag: ['@spec-55'],
  }, async ({ page, workerStack }) => {
    await openWelcome(page)
    const link = await copiedLinkTo(page, messageContaining(page, 'Welcome to the team!'))
    expect(link).toMatch(/\/w\/workspace-acme\/chats\/chat-welcome\?message=message-welcome-1$/)
    await postMessages(workerStack, 'chat-welcome', numberedMessages('linked-filler-', 'Linked filler ', 60))
    await expect(messageContaining(page, 'Linked filler 60')).toHaveCount(1)
    await openChat(page, 'Standup')
    await page.goto(link)
    const linked = messageContaining(page, 'Welcome to the team!')
    await expect(linked).toHaveAttribute('aria-current', 'true')
    await expect(linked).toBeInViewport()
    await expect(messageContaining(page, 'Linked filler 60')).not.toBeInViewport()
  })

  test('As a member, I open a link to a thread reply: its thread opens on it', { tag: ['@spec-55'] }, async ({
    page,
  }) => {
    await openWelcome(page)
    await replyInThread(page, 'Linked from elsewhere')
    const link = await copiedLinkTo(page, repliesOf(page).filter({ hasText: 'Linked from elsewhere' }))
    await openChat(page, 'Standup')
    await page.goto(link)
    await expect(threadToggleOf(page)).toHaveAttribute('aria-expanded', 'true')
    await expect(repliesOf(page).filter({ hasText: 'Linked from elsewhere' })).toHaveAttribute('aria-current', 'true')
    await expect(messageContaining(page, alicesWelcomeMessage).first()).not.toHaveAttribute('aria-current')
  })

  test('As a member outside a private chat, a link to one of its messages shows me nothing of it', {
    tag: ['@spec-55'],
  }, async ({ page, browser, workerStack }) => {
    await openChat(page, 'Setup helper')
    const link = await copiedLinkTo(page, messageContaining(page, 'Set up the dev environment.'))
    const leePage = await openPageAs(browser, workerStack, 'member-lee')
    await leePage.goto(link)
    await expect(mainOf(leePage)).toContainText("This chat doesn't exist or you don't have access")
    await expect(mainOf(leePage).getByRole('link', { name: 'Back to the workspace' })).toHaveAttribute(
      'href',
      '/w/workspace-acme',
    )
    await expect(mainOf(leePage)).not.toContainText('Set up the dev environment.')
    await leePage.context().close()
  })
})
