import { openPageAs, type WorkerStack } from '../stack'
import {
  agentReplyText,
  chooseMemberAction,
  composerOf,
  creationFormOf,
  expect,
  type FileChooser,
  giveWorkspaceRole,
  insertWorkspaceRole,
  invite,
  localRuntimesSectionOf,
  machineTest,
  mainOf,
  membersSectionOf,
  messageContaining,
  messageItemsOf,
  onePixelPng,
  openChat,
  openProfile,
  openSettings,
  type Page,
  panelTabOf,
  pendingInvitesOf,
  sendMessage,
  settingsLinkOf,
  sidebarOf,
  signedOutScreenOf,
  signInThroughProvider,
  switcherOf,
  tabPanelOf,
  test,
  toastOf,
} from './fixtures'

const frozenNotice = 'This chat is frozen: its owner left the workspace'
const bobsChatId = 'chat-bobs-runtime'
const streamReconnectWaitMilliseconds = 2500
const bobsChatName = "Bob's runtime"

const memberRowOf = (page: Page, name: string) =>
  membersSectionOf(page).getByRole('list', { name: 'Members' }).getByRole('listitem').filter({ hasText: name })
const sectionOf = (page: Page, sectionName: string) => mainOf(page).getByRole('region', { name: sectionName })

const removeMember = async (page: Page, name: string) => {
  await chooseMemberAction(page, name, 'Remove from workspace')
  await page.getByRole('dialog', { name: 'Remove member' }).getByRole('button', { name: 'Remove' }).click()
  await expect(page.getByRole('dialog', { name: 'Remove member' })).toHaveCount(0)
  await expect(memberRowOf(page, name)).toHaveCount(0)
}

const openChatWithStream = async (page: Page, chatName: string) => {
  const streamOpened = page.waitForEvent('websocket', (socket) => socket.url().endsWith('/api/stream'))
  await openChat(page, chatName)
  await streamOpened
}

const insertBobsRuntimeChat = async (workerStack: WorkerStack) => {
  await workerStack.database.$client.begin(async (sql) => {
    await sql`
      insert into chats (workspace_id, id, type, visibility, owner_kind, owner_user_id, name, local_session, archived, created_at)
      values ('workspace-acme', ${bobsChatId}, 'runtime', 'private', 'user', 'member-bob', ${bobsChatName}, false, false, now())`
    await sql`
      insert into chat_participants (workspace_id, chat_id, user_id, role_id)
      values ('workspace-acme', ${bobsChatId}, 'member-bob', 'owner'), ('workspace-acme', ${bobsChatId}, 'member-alice', 'prompter')`
  })
}

test.describe('Team', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await openSettings(page, 'Members and roles')
  })

  test('As a member who can invite, I invite a person by email: they sign in through the auth provider, land in Acme and are listed as a member', {
    tag: ['@spec-36', '@smoke'],
  }, async ({ page, browser, workerStack }) => {
    await invite(page, 'Nina@Example.com')
    await expect(toastOf(page).getByRole('status')).toHaveText(
      'Nina@Example.com is invited and gets in the next time they sign in',
    )
    await expect(pendingInvitesOf(page)).toHaveCount(1)
    await expect(pendingInvitesOf(page)).toContainText('nina@example.com')
    await expect(pendingInvitesOf(page)).toContainText('Member')
    await expect(pendingInvitesOf(page)).toContainText('Expires in 7 days')

    const ninaPage = await openPageAs(browser, workerStack, null)
    await signInThroughProvider(ninaPage, 'nina@example.com')
    await expect(switcherOf(ninaPage)).toContainText('Acme')
    await expect(creationFormOf(ninaPage)).toHaveCount(0)

    await expect(pendingInvitesOf(page)).toHaveCount(0)
    await expect(memberRowOf(page, 'nina@example.com')).toContainText('nina')
    await ninaPage.context().close()
  })

  test('As a member who can invite, I invite an external guest: they reach only the chat they are added to, never the public channels', {
    tag: ['@spec-36'],
  }, async ({ page, browser, workerStack }) => {
    await membersSectionOf(page).getByRole('button', { name: 'Invite member' }).click()
    const form = membersSectionOf(page).getByRole('form', { name: 'Invite member' })
    await form.getByRole('textbox', { name: 'Email' }).fill('olive@example.com')
    await form.getByRole('combobox', { name: 'Role' }).selectOption('external-guest')
    await expect(form).toContainText('An external guest reaches only the chats they are added to')
    await form.getByRole('button', { name: 'Invite' }).click()
    await expect(pendingInvitesOf(page)).toContainText('External guest')

    const olivePage = await openPageAs(browser, workerStack, null)
    await signInThroughProvider(olivePage, 'olive@example.com')
    await expect(switcherOf(olivePage)).toContainText('Acme')
    await expect(memberRowOf(page, 'olive@example.com')).toContainText('External guest')
    await expect(memberRowOf(page, 'olive@example.com').getByRole('combobox')).toHaveCount(0)

    await workerStack.database.$client`
      insert into chat_participants (workspace_id, chat_id, user_id, role_id)
      select 'workspace-acme', 'chat-invoice-bug', id, 'prompter' from users where email = 'olive@example.com'`
    await expect(sidebarOf(olivePage)).toContainText('Invoice bug')
    await expect(sidebarOf(olivePage)).not.toContainText('Welcome')
    await expect(sidebarOf(olivePage)).not.toContainText('Onboarding')
    await sidebarOf(olivePage)
      .getByRole('button', { name: /^Browse public chats/ })
      .click()
    await expect(olivePage.getByRole('dialog', { name: 'Browse public chats' })).toContainText('No chats to join')
    await olivePage.context().close()
  })

  test("As a member who manages members, I change when an external guest's access ends", {
    tag: ['@spec-36'],
  }, async ({ page, workerStack }) => {
    await giveWorkspaceRole(workerStack, 'member-lee', 'external-guest')
    await expect(memberRowOf(page, 'Lee')).toContainText('Access never ends')

    await chooseMemberAction(page, 'Lee', 'Change when access ends')
    const form = page.getByRole('form', { name: 'Change when access ends' })
    await form.getByRole('combobox', { name: 'Access ends after' }).selectOption('never')
    await expect(form).toContainText('Their access never ends on its own')
    await form.getByRole('combobox', { name: 'Access ends after' }).selectOption('30')
    await expect(form).not.toContainText('Their access never ends on its own')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect(toastOf(page).getByRole('status')).toHaveText("Lee's access ends in 30 days")
    await expect(memberRowOf(page, 'Lee')).toContainText('Access ends in 30 days')
  })

  test('As a member who can invite, I revoke a pending invite', {
    tag: ['@spec-36'],
  }, async ({ page }) => {
    await invite(page, 'nina@example.com')
    await expect(pendingInvitesOf(page)).toHaveCount(1)
    await membersSectionOf(page).getByRole('button', { name: 'Revoke the invite of nina@example.com' }).click()
    await expect(toastOf(page).getByRole('status')).toHaveText('Invite of nina@example.com revoked')
    await expect(pendingInvitesOf(page)).toHaveCount(0)
  })

  test('As a member who manages members, I promote Bob to Admin and he sees Workspace settings without a reload; demoting him takes it away', {
    tag: ['@spec-36'],
  }, async ({ page, browser, workerStack }) => {
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await expect(switcherOf(bobPage)).toContainText('Acme')
    await expect(settingsLinkOf(bobPage)).toHaveCount(0)

    await membersSectionOf(page).getByRole('combobox', { name: 'Role of Bob' }).selectOption('admin')
    await expect(toastOf(page).getByRole('status')).toHaveText('Bob is now Admin')
    await expect(settingsLinkOf(bobPage)).toBeVisible()
    await openSettings(bobPage, 'Members and roles')
    await expect(membersSectionOf(bobPage)).toBeVisible()
    await expect(memberRowOf(bobPage, 'Bob').getByRole('combobox')).toHaveCount(0)
    await expect(memberRowOf(bobPage, 'Alice').getByRole('combobox', { name: 'Role of Alice' })).toBeEnabled()

    await membersSectionOf(page).getByRole('combobox', { name: 'Role of Bob' }).selectOption('member')
    await expect(settingsLinkOf(bobPage)).toHaveCount(0)
    await expect(membersSectionOf(bobPage)).toHaveCount(0)
    await expect(mainOf(bobPage)).toContainText('Your workspace role does not give access to this page')
    await bobPage.context().close()
  })

  test('As a member who manages members, I sign Bob out everywhere: his open page signs out of Acme and he stays a member', {
    tag: ['@spec-36', '@spec-05'],
  }, async ({ page, browser, workerStack }) => {
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await openChatWithStream(bobPage, 'Welcome')

    await chooseMemberAction(page, 'Bob', 'Sign out everywhere')
    const dialog = page.getByRole('dialog', { name: 'Sign out everywhere' })
    await dialog.getByRole('button', { name: 'Sign out everywhere' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(toastOf(page).getByRole('status')).toHaveText('Bob is signed out everywhere')

    await expect(signedOutScreenOf(bobPage, 'Acme')).toBeVisible()
    await expect(memberRowOf(page, 'Bob')).toBeVisible()
    await bobPage.context().close()
  })

  machineTest(
    'As a member who manages members, I remove Bob mid-reply: his page signs out of Acme, his machine is removed and his runtime chat stays frozen until I take it over',
    { tag: ['@spec-36', '@slow'] },
    async ({ page, browser, workerStack, agentScript, release, machine }) => {
      await machine({ owner: 'member-bob' })
      await insertBobsRuntimeChat(workerStack)
      await agentScript(bobsChatId, { hold: 'answer' })
      const bobPage = await openPageAs(browser, workerStack, 'member-bob')
      let bobStreamConnections = 0
      bobPage.on('websocket', (socket) => {
        if (socket.url().endsWith('/api/stream')) bobStreamConnections++
      })
      await openChat(bobPage, bobsChatName)
      await page.goto('/w/workspace-acme/settings/runtime')
      await expect(localRuntimesSectionOf(page)).toContainText('1 member uses their machine')
      await openChat(page, bobsChatName)
      await sendMessage(page, 'Watch this')
      await expect(messageContaining(bobPage, 'Understood,')).toHaveCount(1)

      await openSettings(page, 'Members and roles')
      await removeMember(page, 'Bob')
      await expect(signedOutScreenOf(bobPage, 'Acme')).toBeVisible()
      await expect(messageItemsOf(bobPage)).toHaveCount(0)
      const streamConnectionsWhenSignedOut = bobStreamConnections
      await bobPage.waitForTimeout(streamReconnectWaitMilliseconds)
      expect(bobStreamConnections).toBe(streamConnectionsWhenSignedOut)
      await expect(signedOutScreenOf(bobPage, 'Acme')).toBeVisible()
      await release('answer')
      await expect
        .poll(
          async () =>
            (await workerStack.database.$client`select removed_at from runtime_hosts where owner_id = 'member-bob'`)[0]
              ?.removed_at,
        )
        .toBeTruthy()
      await page.goto('/w/workspace-acme/settings/runtime')
      await expect(localRuntimesSectionOf(page)).not.toContainText('uses their machine')

      await openChat(page, bobsChatName)
      await expect(mainOf(page)).toContainText(frozenNotice)
      await expect(composerOf(page)).toHaveCount(0)
      const transfer = mainOf(page).getByRole('form', { name: 'Transfer chat' })
      await expect(transfer.getByRole('combobox', { name: 'Transfer to' })).toHaveValue('member-alice')
      await agentScript(bobsChatId, { text: agentReplyText })
      await transfer.getByRole('button', { name: 'Transfer' }).click()
      await expect(toastOf(page).getByRole('status')).toHaveText('Chat transferred to Alice')
      await expect(mainOf(page)).not.toContainText(frozenNotice)
      await expect(mainOf(page)).toContainText('Agent acts as Alice')
      await sendMessage(page, 'Back after the transfer')
      await expect(messageContaining(page, 'Back after the transfer')).toHaveCount(1)
      await expect(messageContaining(page, agentReplyText)).toHaveCount(1)
      await bobPage.context().close()
    },
  )

  test('As a member, I see in my profile where I am signed in, and signing out everywhere signs my other browser out of Acme too', {
    tag: ['@spec-05'],
  }, async ({ page, browser, workerStack }) => {
    const otherBrowserPage = await openPageAs(browser, workerStack, 'member-alice')
    await openChatWithStream(otherBrowserPage, 'Welcome')

    await openProfile(page, 'Account')
    const sessions = mainOf(page).getByRole('list', { name: 'Sessions' }).getByRole('listitem')
    await expect(sessions.filter({ hasText: 'This device' })).toHaveCount(1)
    await expect(sessions.filter({ hasNotText: 'This device' }).first()).toContainText('Signed in')

    await mainOf(page).getByRole('button', { name: 'Sign out everywhere' }).click()
    await page
      .getByRole('dialog', { name: 'Sign out everywhere' })
      .getByRole('button', { name: 'Sign out everywhere' })
      .click()
    await expect(signedOutScreenOf(otherBrowserPage, 'Acme')).toBeVisible()
    await expect(mainOf(page).getByRole('heading', { level: 1, name: 'Account' })).toHaveCount(0)
    await otherBrowserPage.context().close()
  })

  const roleOptionsOf = (page: Page, name: string) =>
    memberRowOf(page, name)
      .getByRole('combobox', { name: `Role of ${name}` })
      .locator('option')
      .evaluateAll((options) => options.map((option) => option.textContent))

  test('As a member who manages members, I give Lee a role within my own permissions only, and it applies to him at once', {
    tag: ['@spec-50'],
  }, async ({ page, browser, workerStack }) => {
    await insertWorkspaceRole(workerStack, 'role-manager', 'Manager', ['members.invite', 'members.manage'])
    await insertWorkspaceRole(workerStack, 'role-finance', 'Finance', ['costs.view'])
    await giveWorkspaceRole(workerStack, 'member-bob', 'role-manager')
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    const leePage = await openPageAs(browser, workerStack, 'member-lee')
    await expect(sidebarOf(leePage).getByRole('link', { name: 'Profile' })).toBeVisible()
    await expect(settingsLinkOf(leePage)).toHaveCount(0)

    await openSettings(bobPage, 'Members and roles')
    expect(await roleOptionsOf(bobPage, 'Lee')).toEqual(['Member', 'Manager'])
    await memberRowOf(bobPage, 'Lee').getByRole('combobox', { name: 'Role of Lee' }).selectOption({ label: 'Manager' })

    await expect(settingsLinkOf(leePage)).toBeVisible()
    await expect(memberRowOf(page, 'Lee').getByRole('combobox', { name: 'Role of Lee' })).toHaveValue('role-manager')
    await bobPage.context().close()
    await leePage.context().close()
  })

  test('As the last Admin, I cannot be demoted by anyone; once Lee is a second Admin, he demotes me', {
    tag: ['@spec-50'],
  }, async ({ page, browser, workerStack }) => {
    await insertWorkspaceRole(workerStack, 'role-manager', 'Manager', ['members.manage'])
    await giveWorkspaceRole(workerStack, 'member-bob', 'role-manager')
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await openSettings(bobPage, 'Members and roles')
    await expect(memberRowOf(bobPage, 'Alice')).toContainText('Admin')
    await expect(memberRowOf(bobPage, 'Alice').getByRole('combobox')).toHaveCount(0)
    await expect(memberRowOf(bobPage, 'Alice').getByRole('button')).toHaveCount(0)
    await expect(memberRowOf(page, 'Alice')).toContainText('Alice (you)')
    await expect(memberRowOf(page, 'Alice')).toContainText('Admin')
    await expect(memberRowOf(page, 'Alice').getByRole('combobox')).toHaveCount(0)
    await expect(memberRowOf(page, 'Alice').getByRole('button')).toHaveCount(0)

    await memberRowOf(page, 'Lee').getByRole('combobox', { name: 'Role of Lee' }).selectOption({ label: 'Admin' })
    const leePage = await openPageAs(browser, workerStack, 'member-lee')
    await openSettings(leePage, 'Members and roles')
    const alicesRole = memberRowOf(leePage, 'Alice').getByRole('combobox', { name: 'Role of Alice' })
    await alicesRole.selectOption({ label: 'Member' })
    await expect(alicesRole).toHaveValue('member')
    await expect(mainOf(page)).toContainText('Your workspace role does not give access to this page')
    await expect(settingsLinkOf(page)).toHaveCount(0)
    await page.goto('/w/workspace-acme/settings')
    await expect(mainOf(page)).toContainText('You have no workspace settings to manage')
    await bobPage.context().close()
    await leePage.context().close()
  })

  test.describe(() => {
    test.beforeEach(async ({ page }) => {
      await page.goto('/')
    })

    test('As a member, I change my display name and it shows everywhere', async ({ page }) => {
      await openProfile(page, 'Account')
      await sectionOf(page, 'Display name').getByRole('textbox', { name: 'Display name' }).fill('Alice D.')
      await sectionOf(page, 'Display name').getByRole('button', { name: 'Save' }).click()
      await expect(sectionOf(page, 'Display name').getByText('Saved')).toBeVisible()

      await openChat(page, 'Welcome')
      await expect(messageItemsOf(page).nth(1)).toContainText('Alice D.')

      await openChat(page, 'Invoice bug')
      await expect(mainOf(page).getByText('Agent acts as')).toContainText('Alice D.')
      await panelTabOf(page, 'Usage').click()
      await expect(tabPanelOf(page).getByRole('row', { name: /Alice D\./ })).toBeVisible()
      await panelTabOf(page, 'Members').click()
      await expect(tabPanelOf(page).getByRole('listitem').filter({ hasText: 'Alice D.' })).toContainText('Owner')
    })

    test('As a member, I click my profile picture to add one that shows next to my name in chat, change it and remove it', async ({
      page,
    }) => {
      const pictureSection = sectionOf(page, 'Profile picture')
      const chooseFileAfter = async (click: () => Promise<void>, file: Parameters<FileChooser['setFiles']>[0]) => {
        const fileChooser = page.waitForEvent('filechooser')
        await click()
        await (await fileChooser).setFiles(file)
      }
      await openProfile(page, 'Account')

      await test.step('shows my initials left of my display name until I click them to add a picture', async () => {
        await expect(pictureSection.locator('img')).toHaveCount(0)
        await expect(pictureSection).toContainText('A')
        await expect(pictureSection.getByRole('button', { name: /picture$/ })).toHaveCount(1)
        const pictureBox = await pictureSection.boundingBox()
        const nameBox = await sectionOf(page, 'Display name').boundingBox()
        expect(pictureBox && nameBox && nameBox.x - pictureBox.x - pictureBox.width).toBeGreaterThanOrEqual(0)
        await chooseFileAfter(() => pictureSection.getByRole('button', { name: 'Add profile picture' }).click(), {
          name: 'me.png',
          mimeType: 'image/png',
          buffer: onePixelPng,
        })
        await expect(pictureSection.locator('img')).toHaveAttribute('src', /^data:image\/jpeg;base64,/)
      })

      await test.step('refuses a file that is not an image when I change the picture, below the picture and my name', async () => {
        await pictureSection.getByRole('button', { name: 'Edit profile picture' }).click()
        await chooseFileAfter(() => page.getByRole('menuitem', { name: 'Change picture' }).click(), {
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('not an image'),
        })
        const refusal = mainOf(page).getByText('A profile picture must be a small PNG, JPEG or WebP image')
        await expect(refusal).toBeVisible()
        const pictureBox = await pictureSection.boundingBox()
        const refusalBox = await refusal.boundingBox()
        expect(pictureBox && refusalBox && refusalBox.y - pictureBox.y - pictureBox.height).toBeGreaterThanOrEqual(0)
      })

      await test.step('shows the picture next to my name in a chat, and initials for members without one', async () => {
        await openChat(page, 'Welcome')
        await expect(messageItemsOf(page).nth(1).locator('img')).toHaveAttribute('src', /^data:image\/jpeg;base64,/)
        await expect(messageItemsOf(page).nth(0).locator('img')).toHaveCount(0)
        await expect(messageItemsOf(page).nth(0)).toContainText('B')
      })

      await test.step('removes the picture', async () => {
        await openProfile(page, 'Account')
        await pictureSection.getByRole('button', { name: 'Edit profile picture' }).click()
        await page.getByRole('menuitem', { name: 'Remove picture' }).click()
        await expect(pictureSection.locator('img')).toHaveCount(0)
        await expect(pictureSection.getByRole('button', { name: 'Add profile picture' })).toBeVisible()
      })
    })
  })
})
