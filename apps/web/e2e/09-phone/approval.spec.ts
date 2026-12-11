import {
  chatLinkOf,
  expect,
  mainOf,
  messageItemsOf,
  openPrompterWithKey,
  type Page,
  research,
  sendMessage,
  test,
  workingIndicatorOf,
} from '../06-connectors/fixtures'
import { openChatOnPhone } from './fixtures'

const approvalCardOf = (page: Page) => messageItemsOf(page).getByRole('region', { name: 'Tool approval' })

test.describe('Phone approvals', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a chat owner on a phone, I approve a guest’s tool call from the bar that leads to it', {
    tag: ['@spec-62'],
  }, async ({ page, browser, workerStack, agentScript }) => {
    const bobPage = await openPrompterWithKey(browser, workerStack, research)
    await agentScript(research, {
      steps: [{ tool: 'crm-update', arguments: { text: 'Renewal on 1 May' } }],
      text: 'Updated the record.',
    })
    await sendMessage(bobPage, 'Bob asks to update the record')
    await expect(approvalCardOf(bobPage)).toContainText("Waiting for Alice's approval")
    await expect(
      chatLinkOf(bobPage, 'Research').getByRole('img', { name: 'The agent is waiting for an answer' }),
    ).toHaveCount(0)

    await openChatOnPhone(page, 'Research')
    await mainOf(page)
      .getByRole('link', { name: /The agent asks for your approval/ })
      .tap()
    await expect(approvalCardOf(page)).toBeInViewport()
    const approve = approvalCardOf(page).getByRole('button', { name: 'Approve' })
    expect((await approve.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await approve.tap()
    await expect(approvalCardOf(page)).toContainText('Approved by Alice')
    await expect(workingIndicatorOf(bobPage)).toHaveCount(0)
    await expect(messageItemsOf(page).filter({ hasText: 'Updated the record.' })).toHaveCount(1)
    await expect(mainOf(page).getByRole('link', { name: /The agent asks for your approval/ })).toHaveCount(0)
    await bobPage.context().close()
  })
})
