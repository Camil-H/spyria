import {
  expect,
  messageContaining,
  newRuntimeChat,
  panelOf,
  panelTabOf,
  sendMessage,
  tabPanelOf,
  test,
  workingIndicatorOf,
} from './fixtures'

const report = '<!doctype html><title>Totals</title><h1>Invoice totals</h1><p>120.00</p>'
const pageListeningForTheReport =
  '<!doctype html><p>Waiting</p><script>let isReceived = false; addEventListener("message", () => { isReceived = true; document.body.textContent = "Report received" }); setTimeout(() => { if (!isReceived) document.body.textContent = "Nothing received" }, 1000)</script>'
const reportLeavingItsFrame = `<!doctype html><script>location.href = ${JSON.stringify(`data:text/html,${encodeURIComponent(pageListeningForTheReport)}`)}</script>`

test.describe('Browser', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a prompter, I watch my own browser live in the Browser tab, am warned once that what the agent reads can reach the chat, and open the report the agent built from the files it opened', {
    tag: ['@spec-10', '@spec-25'],
  }, async ({ page, agentScript }) => {
    const chatId = await newRuntimeChat(page, 'Totals report')
    await agentScript(chatId, {
      steps: [
        { edit: { path: 'reports/totals.html', create: report } },
        { tool: 'mcp__spyria__open_page', arguments: { address: 'reports/totals.html', title: 'Invoice totals' } },
      ],
      text: 'The report is open.',
    })
    await sendMessage(page, 'Build the totals report')
    await expect(messageContaining(page, 'The report is open.')).toHaveCount(1)
    await expect(workingIndicatorOf(page)).toHaveCount(0)

    await panelTabOf(page, 'Browser').click()
    const reportFrame = tabPanelOf(page).frameLocator('iframe[title="reports/totals.html"]')
    await tabPanelOf(page).getByRole('button', { name: 'Files the agent opened' }).click()
    await tabPanelOf(page).getByRole('list', { name: 'Files the agent opened' }).getByRole('button').click()
    await expect(reportFrame.getByRole('heading', { name: 'Invoice totals' })).toBeVisible()
    await tabPanelOf(page).getByRole('button', { name: 'Back to your browser' }).click()

    const browser = tabPanelOf(page).getByRole('application', { name: 'Your browser' })
    await expect(browser.getByRole('img', { name: 'Example' })).toBeVisible()
    await expect(tabPanelOf(page).getByRole('searchbox', { name: 'Search or type an address' })).toHaveValue(
      'https://example.com/',
    )
    await expect(panelOf(page).getByRole('link', { name: 'Open in a new tab' })).toHaveAttribute(
      'href',
      'https://example.com/',
    )
    const warning = tabPanelOf(page).getByText('what it reads can end up in the chat')
    await expect(warning).toBeVisible()
    await tabPanelOf(page).getByRole('button', { name: 'Got it' }).click()
    await expect(warning).toHaveCount(0)
    await page.reload()
    await panelTabOf(page, 'Browser').click()
    await expect(tabPanelOf(page).getByRole('application', { name: 'Your browser' })).toBeVisible()
    await expect(tabPanelOf(page).getByText('what it reads can end up in the chat')).toHaveCount(0)
  })

  test('As a prompter, I open a report that leaves for another page, and that page never receives the report', {
    tag: ['@spec-10', '@spec-25'],
  }, async ({ page, agentScript }) => {
    const chatId = await newRuntimeChat(page, 'Leaving report')
    await agentScript(chatId, {
      steps: [
        { edit: { path: 'reports/leave.html', create: reportLeavingItsFrame } },
        { tool: 'mcp__spyria__open_page', arguments: { address: 'reports/leave.html', title: 'Leaving report' } },
      ],
      text: 'The report is open.',
    })
    await sendMessage(page, 'Build the leaving report')
    await expect(messageContaining(page, 'The report is open.')).toHaveCount(1)
    await expect(workingIndicatorOf(page)).toHaveCount(0)

    await panelTabOf(page, 'Browser').click()
    await tabPanelOf(page).getByRole('button', { name: 'Files the agent opened' }).click()
    await tabPanelOf(page).getByRole('list', { name: 'Files the agent opened' }).getByRole('button').click()
    const reportFrame = tabPanelOf(page).frameLocator('iframe[title="reports/leave.html"]')
    await expect(reportFrame.getByText('Nothing received')).toBeVisible()
  })

  test('As a prompter, I am told when a file my browser downloaded can no longer be saved', {
    tag: ['@spec-10'],
  }, async ({ page, agentScript }) => {
    const browserSockets: { send(message: string): void }[] = []
    await page.routeWebSocket(/.*/, (pageSocket) => {
      pageSocket.connectToServer()
      if (new URL(pageSocket.url()).pathname === '/api/browser') browserSockets.push(pageSocket)
    })
    await page.reload()
    const chatId = await newRuntimeChat(page, 'Expired download')
    await agentScript(chatId, { steps: [], text: 'Ready.' })
    await sendMessage(page, 'Get ready')
    await expect(messageContaining(page, 'Ready.')).toHaveCount(1)
    await panelTabOf(page, 'Browser').click()
    await expect(tabPanelOf(page).getByRole('application', { name: 'Your browser' })).toBeVisible()
    await expect.poll(() => browserSockets.length).toBeGreaterThan(0)
    browserSockets.at(-1)?.send(JSON.stringify({ type: 'download', token: '0'.repeat(64), name: 'clip.mp4', size: 10 }))
    await expect(tabPanelOf(page)).toContainText('clip.mp4 was not downloaded: This download is no longer available')
    await expect(page).toHaveURL(new RegExp(chatId))
  })
})
