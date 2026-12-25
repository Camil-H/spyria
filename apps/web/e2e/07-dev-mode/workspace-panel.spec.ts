import { readFile } from 'node:fs/promises'
import {
  type AgentScript,
  configureGitHubApp,
  expect,
  finished,
  messageContaining,
  newDevChat,
  type Page,
  panelTabOf,
  sendMessage,
  serverUrl,
  tabPanelOf,
  test,
} from './fixtures'

const appFix = {
  path: 'src/app.ts',
  oldText: 'export const total = 1\n',
  newText: 'export const total = 2\n',
}
const commitCommand = `git add src/app.ts && git -c user.name='Pi Agent' -c user.email=agent@example.com commit -qm 'Fix the totals' -m 'The total was off by one.'`
const treeRowOf = (page: Page, name: string) =>
  tabPanelOf(page).getByRole('button', { name: new RegExp(`^${name.replaceAll('.', '\\.')}`) })
const changeOf = (page: Page, path: string) =>
  tabPanelOf(page).getByRole('button', { name: new RegExp(`^${path.replace('.', '\\.')}`) })

const devChatWithEdits = async (page: Page, agentScript: AgentScript, name: string, extraSteps: object[] = []) => {
  await configureGitHubApp(page)
  const chatId = await newDevChat(page, name, 'acme/app')
  await agentScript(chatId, {
    steps: [{ edit: appFix }, { edit: { path: 'src/new.ts', create: 'export const added = true\n' } }, ...extraSteps],
    text: 'Edited the totals.',
  })
  await sendMessage(page, 'Fix the totals')
  await expect(messageContaining(page, 'Edited the totals.')).toHaveCount(1)
  await finished(page)
  return chatId
}

test.describe('Workspace panel', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test('As a member, I download a file and a folder from Files, and send a new version that replaces the file in the runtime', {
    tag: ['@spec-40'],
  }, async ({ page, agentScript }) => {
    await configureGitHubApp(page)
    const chatId = await newDevChat(page, 'Brand files', 'acme/app')
    await agentScript(chatId, {
      steps: [{ edit: { path: 'brand/notes.txt', create: 'Draft headline\n' } }],
      text: 'Wrote the notes.',
    })
    await sendMessage(page, 'Write the notes')
    await expect(messageContaining(page, 'Wrote the notes.')).toHaveCount(1)
    await finished(page)

    await expect(tabPanelOf(page).getByRole('button', { name: 'Download all' })).toBeVisible()
    await treeRowOf(page, 'brand').click()
    const folderDownload = page.waitForEvent('download')
    await tabPanelOf(page).getByRole('button', { name: 'Download brand as a zip' }).click()
    expect((await folderDownload).suggestedFilename()).toBe('brand.zip')
    await treeRowOf(page, 'notes.txt').hover()
    const fileDownload = page.waitForEvent('download')
    await tabPanelOf(page).getByRole('button', { name: 'Download notes.txt' }).click()
    const downloaded = await fileDownload
    expect(downloaded.suggestedFilename()).toBe('notes.txt')
    expect(await readFile(String(await downloaded.path()), 'utf8')).toBe('Draft headline\n')

    await treeRowOf(page, 'notes.txt').click()
    const viewer = tabPanelOf(page).getByRole('region', { name: 'brand/notes.txt' })
    await expect(viewer.locator('code')).toHaveText('Draft headline')
    const fileChooser = page.waitForEvent('filechooser')
    await viewer.getByRole('button', { name: 'Send a new version of notes.txt' }).click()
    await (await fileChooser).setFiles({
      name: 'notes final.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Final headline\n'),
    })
    const filesToSend = page.getByRole('list', { name: 'Files to send' })
    await expect(filesToSend).toContainText('new version of brand/notes.txt')
    await expect(filesToSend).toContainText('15 B')
    await agentScript(chatId, { steps: [], text: 'Read the new headline.' })
    await sendMessage(page, 'Tightened the headline')
    const sent = messageContaining(page, 'Tightened the headline')
    await expect(sent).toContainText('New version of brand/notes.txt')
    await expect(messageContaining(page, 'Read the new headline.')).toHaveCount(1)
    await finished(page)
    await viewer.getByRole('button', { name: 'All files' }).click()
    await treeRowOf(page, 'notes.txt').click()
    await expect(viewer.locator('code')).toHaveText('Final headline')
  })

  test('As a member, I browse the repository tree in Files, without .git, and open README.md highlighted', {
    tag: ['@spec-40'],
  }, async ({ page }) => {
    await configureGitHubApp(page)
    await newDevChat(page, 'Browse files', 'acme/app')
    await sendMessage(page, 'stub:ls')
    await expect(messageContaining(page, 'only-in-acme-app.txt')).toHaveCount(1)
    await finished(page)
    await expect(panelTabOf(page, 'Files')).toHaveAttribute('aria-selected', 'true')
    const rows = tabPanelOf(page).getByRole('list').first().getByRole('listitem')
    await expect(rows).toHaveText(['src', 'AGENTS.md', 'only-in-acme-app.txt', 'README.md'])
    await expect(tabPanelOf(page).getByText('.git', { exact: true })).toHaveCount(0)
    await treeRowOf(page, 'README.md').click()
    const viewer = tabPanelOf(page).getByRole('region', { name: 'README.md' })
    await expect(viewer.locator('code')).toHaveText('# acme app')
    await expect(viewer.locator('code [class^="hljs-"]').first()).toBeVisible()
    await viewer.getByRole('button', { name: 'All files' }).click()
    await treeRowOf(page, 'src').click()
    await treeRowOf(page, 'app.ts').click()
    const source = tabPanelOf(page).getByRole('region', { name: 'src/app.ts' })
    await expect(source.locator('code .hljs-keyword').first()).toHaveText('export')
  })

  test('As a member, I see the agent’s edited and created files in Changes with their diff against the base, marked in Files', {
    tag: ['@spec-40'],
  }, async ({ page, agentScript }) => {
    await devChatWithEdits(page, agentScript, 'Edit totals')
    const src = treeRowOf(page, 'src')
    await expect(src.getByRole('img', { name: 'Contains changes' })).toBeVisible()
    await src.click()
    await expect(treeRowOf(page, 'app.ts').getByRole('img', { name: 'Modified' })).toBeVisible()
    await expect(treeRowOf(page, 'new.ts').getByRole('img', { name: 'Added' })).toBeVisible()
    await expect(treeRowOf(page, 'README.md').getByRole('img')).toHaveCount(0)

    await panelTabOf(page, 'Changes').click()
    await expect(changeOf(page, 'src/app.ts')).toContainText(/\+1 [−-]1/)
    await expect(changeOf(page, 'src/app.ts')).not.toContainText('Modified')
    await expect(changeOf(page, 'src/new.ts')).toContainText(/Added \+1 [−-]0/)
    const diff = tabPanelOf(page).getByRole('table', { name: 'Diff of src/app.ts' })
    await expect(diff).toContainText('- export const total = 1')
    await expect(diff).toContainText('+ export const total = 2')
  })

  test('As a member, I see Changes split the files not staged from the agent’s commit, shown with its author, time and description', {
    tag: ['@spec-40'],
  }, async ({ page, agentScript }) => {
    await devChatWithEdits(page, agentScript, 'Commit totals', [{ command: commitCommand }])
    await panelTabOf(page, 'Changes').click()
    await expect(tabPanelOf(page).getByRole('heading', { level: 3 })).toHaveText([
      'Not staged',
      /^[0-9a-f]{7} Fix the totals$/,
    ])
    const notStaged = tabPanelOf(page).getByRole('region', { name: 'Not staged', exact: true })
    await expect(notStaged.getByRole('button', { name: /^src\/new\.ts/ })).toContainText(/Added \+1 [−-]0/)
    const commit = tabPanelOf(page).getByRole('region', { name: /^Commit [0-9a-f]{7}$/ })
    await expect(commit).toContainText(/Pi Agent · \d\d:\d\d/)
    await expect(commit).toContainText('The total was off by one.')
    await expect(commit.getByRole('button', { name: /^src\/app\.ts/ })).toContainText(/\+1 [−-]1/)
  })

  test('As a member, I come back to Changes and see its last diffs at once while they are read again from the runtime', {
    tag: ['@spec-40'],
  }, async ({ page, agentScript }) => {
    await devChatWithEdits(page, agentScript, 'Revisit totals')
    await panelTabOf(page, 'Changes').click()
    await expect(changeOf(page, 'src/app.ts')).toContainText(/\+1 [−-]1/)
    await panelTabOf(page, 'Files').click()
    const heldReads: string[] = []
    const release = Promise.withResolvers<void>()
    await page.route(/\/workspace\/(changes|commits|status)\b/, async (route) => {
      heldReads.push(route.request().url())
      await release.promise
      await route.continue()
    })
    await panelTabOf(page, 'Changes').click()
    await expect(changeOf(page, 'src/app.ts')).toContainText(/\+1 [−-]1/)
    await expect(tabPanelOf(page).getByRole('button', { name: 'Refresh' })).toHaveAttribute('aria-busy', 'true')
    await expect.poll(() => heldReads.length).toBe(3)
    release.resolve()
    await expect(tabPanelOf(page).getByRole('button', { name: 'Refresh' })).toHaveAttribute('aria-busy', 'false')
    await expect(changeOf(page, 'src/app.ts')).toContainText(/\+1 [−-]1/)
  })

  test('As a member, I close every file in Changes with Collapse all and open them all again with Open all', {
    tag: ['@spec-40'],
  }, async ({ page, agentScript }) => {
    await devChatWithEdits(page, agentScript, 'Fold totals', [{ command: commitCommand }])
    await panelTabOf(page, 'Changes').click()
    const files = tabPanelOf(page).getByRole('button', { name: /^src\// })
    await expect(files).toHaveCount(2)
    await files.first().click()
    await expect(files.first()).toHaveAttribute('aria-expanded', 'false')
    await expect(files.last()).toHaveAttribute('aria-expanded', 'true')

    await tabPanelOf(page).getByRole('button', { name: 'Collapse all' }).click()
    for (const file of await files.all()) await expect(file).toHaveAttribute('aria-expanded', 'false')
    await expect(tabPanelOf(page).getByRole('table')).toHaveCount(0)

    await tabPanelOf(page).getByRole('button', { name: 'Open all' }).click()
    for (const file of await files.all()) await expect(file).toHaveAttribute('aria-expanded', 'true')
    await expect(tabPanelOf(page).getByRole('button', { name: 'Collapse all' })).toBeVisible()
  })

  test('As a member, I see a stopped runtime’s last snapshot as asleep, and Wake restarts it and refreshes the tabs, but not while the chat’s owner has left the workspace', {
    tag: ['@spec-40', '@slow'],
  }, async ({ page, agentScript, workerStack }) => {
    const chatId = await devChatWithEdits(page, agentScript, 'Sleepy totals')
    await expect
      .poll(async () => {
        const [runtime] = await workerStack.database
          .$client`select workspace_snapshot from runtimes where chat_id = ${chatId}`
        return String(JSON.parse(runtime?.workspace_snapshot ?? '{}').changes?.files)
      })
      .toBe('M\0src/app.ts\0A\0src/new.ts\0')
    await fetch(
      `${serverUrl}/test/runtime?${new URLSearchParams({ db: workerStack.databaseName, chat: chatId, stop: 'true' })}`,
      {
        method: 'POST',
      },
    )
    const asleep = tabPanelOf(page).getByRole('status').filter({ hasText: 'Runtime asleep' })
    await panelTabOf(page, 'Changes').click()
    await expect(asleep).toBeVisible()
    await expect(changeOf(page, 'src/app.ts')).toContainText(/\+1 [−-]1/)
    await panelTabOf(page, 'Files').click()
    await expect(asleep).toBeVisible()
    await expect(treeRowOf(page, 'src').getByRole('img', { name: 'Contains changes' })).toBeVisible()
    await treeRowOf(page, 'README.md').click()
    await expect(tabPanelOf(page)).toContainText('This file cannot be read now')
    await tabPanelOf(page).getByRole('button', { name: 'All files' }).click()
    const sql = workerStack.database.$client
    await sql`update memberships set removed_at = now() where workspace_id = 'workspace-acme' and user_id = 'member-bob'`
    await sql`update chats set owner_user_id = 'member-bob' where id = ${chatId}`
    await expect(asleep).toContainText('The owner of this chat left the workspace, so its runtime stays asleep')
    await expect(asleep.getByRole('button', { name: 'Wake' })).toHaveCount(0)
    await sql`update chats set owner_user_id = 'member-alice' where id = ${chatId}`
    await sql`update memberships set removed_at = null where workspace_id = 'workspace-acme' and user_id = 'member-bob'`
    await expect(asleep).not.toContainText('left the workspace')
    await asleep.getByRole('button', { name: 'Wake' }).click()
    await expect(asleep).toHaveCount(0, { timeout: 30_000 })
    await treeRowOf(page, 'README.md').click()
    await expect(tabPanelOf(page).getByRole('region', { name: 'README.md' }).locator('code')).toHaveText('# acme app')
  })
})
