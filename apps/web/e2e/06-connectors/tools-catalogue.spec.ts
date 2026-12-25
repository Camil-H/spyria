import { openPageAs, type WorkerStack } from '../stack'
import { fakeMcpUrl } from '../stack-ports'
import {
  accountOf,
  addLlmKey,
  approvalsOf,
  chooseConnectionAction,
  connectionsOf,
  expect,
  githubSectionOf,
  inPopup,
  type Locator,
  lastToolResultOf,
  logInAtFakeProvider,
  mainOf,
  messageItemsOf,
  openPanelTab,
  openProfile,
  openSettings,
  type Page,
  promptTool,
  research,
  tabPanelOf,
  test,
} from './fixtures'

test.describe('Tools catalogue', () => {
  test.use({ sharedCrm: false })
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  const crmUrl = `http://host.docker.internal:${new URL(fakeMcpUrl).port}/shared/mcp`
  const settingsSectionOf = (page: Page) => mainOf(page).getByRole('region', { name: 'Servers' })
  const serverCardOf = (page: Page, name: string) =>
    settingsSectionOf(page).getByRole('list', { name: 'Servers' }).getByRole('listitem', { name })
  const crmCardOf = (page: Page) => serverCardOf(page, 'CRM')
  const openServer = async (page: Page, name: string) => {
    const header = serverCardOf(page, name).getByRole('button', { name: new RegExp(`^${name}`) })
    await header.click()
    await expect(header).toHaveAttribute('aria-expanded', 'true')
  }
  const notOffered = (serverName: string, tool: string) => `Tool ${serverName}-${tool} not found`

  const afterSaving = async (page: Page, action: () => Promise<unknown>) => {
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        /\/api\/workspace-connections\/[^/]+\/(access|review)$/.test(new URL(response.url()).pathname),
    )
    await action()
    expect((await saved).ok()).toBe(true)
  }
  const accessTo = (page: Page, serverName: string) =>
    serverCardOf(page, serverName).getByRole('region', { name: `Access to ${serverName}` })
  const allToolsFor = async (page: Page, roleName: string, kind: 'Read' | 'Write', serverName: string) => {
    const access = accessTo(page, serverName)
    await access.getByRole('tab', { name: new RegExp(`^${kind}`) }).click()
    return access
      .getByRole('table', { name: `${kind} tools of ${serverName}` })
      .getByRole('checkbox', { name: `All ${kind.toLowerCase()} tools shown for ${roleName}`, exact: true })
  }
  const setAllTools = async (
    page: Page,
    roleName: string,
    kind: 'Read' | 'Write',
    isAllowed: boolean,
    serverName = 'CRM',
  ) => {
    const checkbox = await allToolsFor(page, roleName, kind, serverName)
    await expect(checkbox).toBeChecked({ checked: !isAllowed })
    await afterSaving(page, () => checkbox.click())
    await expect(checkbox).toBeChecked({ checked: isAllowed })
  }
  const openToEveryRole = async (page: Page, serverName = 'CRM') => {
    for (const roleName of ['Admin', 'Member'])
      for (const kind of ['Read', 'Write'] as const) await setAllTools(page, roleName, kind, true, serverName)
  }
  const confirmTools = async (page: Page, serverName: string) => {
    await afterSaving(page, () => serverCardOf(page, serverName).getByRole('button', { name: 'Confirm' }).click())
    await expect(serverCardOf(page, serverName).getByRole('region', { name: `Access to ${serverName}` })).toBeVisible()
  }
  const registerCrm = async (page: Page, workerStack: WorkerStack) => {
    const gatewayName = await addCrm(page, workerStack)
    await confirmTools(page, 'CRM')
    await openToEveryRole(page)
    return gatewayName
  }
  const addCrm = async (page: Page, workerStack: WorkerStack) => {
    await openSettings(page, 'MCP tools')
    await settingsSectionOf(page).getByRole('button', { name: 'Add server' }).click()
    const form = settingsSectionOf(page).getByRole('form', { name: 'Add server' })
    await form.getByLabel('Name').fill('CRM')
    await form.getByLabel('Address').fill(crmUrl)
    await form.getByRole('radio', { name: 'One shared login' }).check()
    await form.getByLabel('Secret header').fill('x-crm-key')
    await form.getByLabel('Secret value').fill('crm-e2e-secret')
    await form.getByRole('button', { name: 'Add server' }).click()
    await expect(crmCardOf(page)).toBeVisible()
    const [row] = await workerStack.database.$client<{ gatewayName: string }[]>`
    select gateway_name as "gatewayName" from workspace_connections where name = 'CRM'`
    return row?.gatewayName ?? ''
  }
  const toolScriptOf = (gatewayName: string, tool: string, text: string, serverName = 'CRM') => ({
    steps: [{ tool: `${gatewayName}-${tool}`, arguments: {} }],
    text,
    stepName: `Used ${tool} (${serverName})`,
  })
  const giveResearchToBob = async (workerStack: WorkerStack) => {
    await workerStack.database.$client.begin(async (sql) => {
      await sql`update chats set owner_user_id = 'member-bob' where id = ${research}`
      await sql`update chat_participants set role_id = 'prompter' where chat_id = ${research} and user_id = 'member-alice'`
      await sql`
      insert into chat_participants (workspace_id, chat_id, user_id, role_id)
      values ('workspace-acme', ${research}, 'member-bob', 'owner')`
    })
  }
  const openAsBobWithKey = async (browser: Parameters<typeof openPageAs>[0], workerStack: WorkerStack) => {
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    await addLlmKey(bobPage, 'Mistral')
    return bobPage
  }
  const toolGrantsSynced = (workerStack: WorkerStack) =>
    expect
      .poll(async () => {
        const [gatewaySync] = await workerStack.database.$client<{ isPending: boolean }[]>`
          select exists(select 1 from jobs where type = 'profile.gateway-sync' and state in ('queued', 'running'))
            as "isPending"`
        return gatewaySync?.isPending
      })
      .toBe(false)
  const promptIn = async (
    workerStack: WorkerStack,
    page: Page,
    agentScript: (chat: string, script: object) => Promise<void>,
    { stepName, ...script }: ReturnType<typeof toolScriptOf>,
    text: string,
  ) => {
    await toolGrantsSynced(workerStack)
    await promptTool(page, agentScript, text, script)
    return lastToolResultOf(page, stepName)
  }
  const untick = async (checkbox: Locator) => {
    await checkbox.click()
    await expect(checkbox).not.toBeChecked()
  }
  const profileCrmOf = async (page: Page) => {
    await openProfile(page, 'MCP connections')
    return connectionsOf(page).getByRole('listitem', { name: 'CRM' })
  }

  test('As a member who can manage the tools catalogue, I register CRM with a secret header, confirm what its tools do and open it to every role: the secret shows only as set, and Bob sees it in his tool connections and his agent uses it', {
    tag: ['@spec-38', '@spec-58', '@smoke'],
  }, async ({ page, browser, workerStack, agentScript }) => {
    const gatewayName = await addCrm(page, workerStack)
    await expect(crmCardOf(page)).toContainText('One shared login, x-crm-key: set')
    await expect(crmCardOf(page)).not.toContainText('crm-e2e-secret')
    await expect(crmCardOf(page)).toContainText('2 tools · 1 read · 1 write')
    const review = crmCardOf(page).getByRole('region', { name: 'Read and write of CRM' })
    await expect(review.getByRole('combobox', { name: 'What lookup does' })).toHaveValue('read')
    await expect(review.getByRole('combobox', { name: 'What update does' })).toHaveValue('write')
    await expect(crmCardOf(page).getByRole('region', { name: 'Access to CRM' })).toHaveCount(0)
    await confirmTools(page, 'CRM')
    await openToEveryRole(page)

    await giveResearchToBob(workerStack)
    const bobPage = await openAsBobWithKey(browser, workerStack)
    await expect(await profileCrmOf(bobPage)).toContainText('Shared login · 2 tools · 1 read · 1 write')
    const result = await promptIn(
      workerStack,
      bobPage,
      agentScript,
      toolScriptOf(gatewayName, 'lookup', 'Found it.'),
      'Look it up',
    )
    await expect(result).toContainText('ran lookup')
    await bobPage.context().close()
  })

  test('As a member who can manage the tools catalogue, I give the Member role Read only on CRM and Bob’s update is refused', {
    tag: ['@spec-38', '@spec-58'],
  }, async ({ page, browser, workerStack, agentScript }) => {
    const gatewayName = await registerCrm(page, workerStack)
    await setAllTools(page, 'Member', 'Write', false)
    await giveResearchToBob(workerStack)
    const bobPage = await openAsBobWithKey(browser, workerStack)
    const update = toolScriptOf(gatewayName, 'update', 'Tried to update.')
    await expect(await promptIn(workerStack, bobPage, agentScript, update, 'Update it')).toContainText(
      notOffered('CRM', 'update'),
    )
    const lookup = toolScriptOf(gatewayName, 'lookup', 'Looked it up.')
    await expect(await promptIn(workerStack, bobPage, agentScript, lookup, 'Look it up')).toContainText('ran lookup')
    await bobPage.context().close()
  })

  test('As a member who can manage the tools catalogue, I untick update for the Admin role in CRM’s Write tools: it is refused on my prompts and the Connected tools tab shows CRM with lookup only', {
    tag: ['@spec-38', '@spec-58'],
  }, async ({ page, workerStack, agentScript }) => {
    const gatewayName = await registerCrm(page, workerStack)
    const access = crmCardOf(page).getByRole('region', { name: 'Access to CRM' })
    await access.getByRole('tab', { name: /^Write/ }).click()
    const writeTools = access.getByRole('table', { name: 'Write tools of CRM' })
    await expect(writeTools.getByRole('checkbox', { name: 'lookup for Admin' })).toHaveCount(0)
    await afterSaving(page, () => untick(writeTools.getByRole('checkbox', { name: 'update for Admin' })))
    await expect(writeTools.getByRole('checkbox', { name: 'update for Member' })).toBeChecked()
    await expect(
      await promptIn(
        workerStack,
        page,
        agentScript,
        toolScriptOf(gatewayName, 'update', 'Tried to update.'),
        'Update it',
      ),
    ).toContainText(notOffered('CRM', 'update'))
    await openPanelTab(page, 'Research', 'Connected tools')
    await expect(tabPanelOf(page).getByRole('listitem').filter({ hasText: 'CRM' })).toHaveText(['CRMlookup'])
  })

  test('As the owner of a chat, I switch CRM off in its Connected tools tab: the agent no longer has its tools in that chat until I switch it back on', {
    tag: ['@spec-59'],
  }, async ({ page, workerStack, agentScript }) => {
    const gatewayName = await registerCrm(page, workerStack)
    await expect(
      await promptIn(
        workerStack,
        page,
        agentScript,
        toolScriptOf(gatewayName, 'lookup', 'Looked it up.'),
        'Look it up first',
      ),
    ).toContainText('ran lookup')
    await openPanelTab(page, 'Research', 'Connected tools')
    const crmSwitch = tabPanelOf(page).getByRole('switch', { name: 'CRM' })
    await expect(crmSwitch).toHaveAttribute('aria-checked', 'true')
    await crmSwitch.click()
    await expect(crmSwitch).toHaveAttribute('aria-checked', 'false')
    await expect(tabPanelOf(page).getByRole('listitem').filter({ hasText: 'CRM' })).toHaveText(['CRMOff in this chat'])
    await expect(
      await promptIn(
        workerStack,
        page,
        agentScript,
        toolScriptOf(gatewayName, 'lookup', 'Tried to look it up.'),
        'Look it up',
      ),
    ).toContainText(new RegExp(`CRM is off for this chat|${notOffered('CRM', 'lookup')}`))
    await expect(messageItemsOf(page).filter({ hasText: 'ran lookup' })).toHaveCount(1)

    await openPanelTab(page, 'Research', 'Connected tools')
    await crmSwitch.click()
    await expect(crmSwitch).toHaveAttribute('aria-checked', 'true')
    await expect(
      await promptIn(
        workerStack,
        page,
        agentScript,
        toolScriptOf(gatewayName, 'lookup', 'Looked it up.'),
        'Look it up again',
      ),
    ).toContainText('ran lookup')
  })

  test('As a member who can manage the tools catalogue, I remove CRM from its folded row: it leaves members’ tool connections and the Connected tools tab, and its calls are refused', {
    tag: ['@spec-38'],
  }, async ({ page, browser, workerStack, agentScript }) => {
    const gatewayName = await registerCrm(page, workerStack)
    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    const bobCrm = await profileCrmOf(bobPage)
    await expect(bobCrm).toContainText('Shared login · 2 tools · 1 read · 1 write')

    await page.reload()
    await expect(crmCardOf(page).getByRole('region', { name: 'Access to CRM' })).toHaveCount(0)
    await crmCardOf(page).getByRole('button', { name: 'Actions for CRM' }).click()
    await page.getByRole('menuitem', { name: 'Remove' }).click()
    await page.getByRole('dialog', { name: 'Remove server' }).getByRole('button', { name: 'Remove' }).click()
    await expect(crmCardOf(page)).toHaveCount(0)
    await expect(bobCrm).toHaveCount(0)
    await openPanelTab(page, 'Research', 'Connected tools')
    await expect(tabPanelOf(page).getByRole('listitem').filter({ hasText: 'CRM' })).toHaveCount(0)
    await expect(
      await promptIn(
        workerStack,
        page,
        agentScript,
        toolScriptOf(gatewayName, 'lookup', 'Tried to look it up.', gatewayName),
        'Look it up',
      ),
    ).toContainText(notOffered(gatewayName, 'lookup'))
    await expect(messageItemsOf(page).filter({ hasText: 'ran lookup' })).toHaveCount(0)
    await bobPage.context().close()
  })
  test('As a member who can manage the tools catalogue, I add a server each member signs in to: I sign in once so its tools are listed, I connect my own account from its card once my role has its tools, and Bob connects his own account from his tool connections', {
    tag: ['@spec-38'],
  }, async ({ page, browser, workerStack }) => {
    await logInAtFakeProvider(page.context(), accountOf('alice-admin'))
    await openSettings(page, 'MCP tools')
    await settingsSectionOf(page).getByRole('button', { name: 'Add server' }).click()
    const form = settingsSectionOf(page).getByRole('form', { name: 'Add server' })
    await form.getByLabel('Name').fill('Docs')
    await form.getByLabel('Address').fill(`http://host.docker.internal:${new URL(fakeMcpUrl).port}/mcp`)
    await expect(form.getByRole('radio', { name: 'Each member signs in' })).toBeChecked()
    await expect(form.getByLabel('Secret value')).toHaveCount(0)
    await expect(form).toContainText('A sign-in window opens: you sign in once so Spyria can list the tools.')
    await inPopup(page, () => form.getByRole('button', { name: 'Sign in and add server' }).click())
    await expect(serverCardOf(page, 'Docs')).toContainText('Each member signs in')
    await expect(serverCardOf(page, 'Docs').getByRole('combobox', { name: 'What whoami does' })).toHaveValue('read')
    await confirmTools(page, 'Docs')
    await setAllTools(page, 'Member', 'Read', true, 'Docs')
    const ownAccount = serverCardOf(page, 'Docs').getByRole('region', { name: 'Your Docs account' })
    await expect(ownAccount).toHaveCount(0)
    await setAllTools(page, 'Admin', 'Read', true, 'Docs')
    await expect(ownAccount).toContainText('Docs is ready for your workspace. Connect your own account')
    await inPopup(page, () => ownAccount.getByRole('button', { name: 'Connect your Docs account' }).click())
    await expect(ownAccount).toHaveCount(0)
    await openProfile(page, 'MCP connections')
    await expect(connectionsOf(page).getByRole('listitem', { name: 'Docs' })).toContainText('Connected')

    const bobPage = await openPageAs(browser, workerStack, 'member-bob')
    const bobAccount = accountOf('bob')
    await logInAtFakeProvider(bobPage.context(), bobAccount)
    await openProfile(bobPage, 'MCP connections')
    const docsRow = connectionsOf(bobPage).getByRole('listitem', { name: 'Docs' })
    await expect(docsRow).toContainText('Not connected')
    await inPopup(bobPage, () => docsRow.getByRole('button', { name: 'Connect Docs' }).click())
    await expect(docsRow).toContainText('Connected')
    await docsRow.getByRole('button', { name: 'Actions for Docs' }).click()
    await expect(bobPage.getByRole('menuitem', { name: 'Disconnect' })).toBeVisible()
    await bobPage.context().close()
  })

  const unregisteredUrl = `http://host.docker.internal:${new URL(fakeMcpUrl).port}/unregistered/mcp`
  const organizationAppQuestion = "Do you have the client ID and secret of your organization's OAuth app for localhost?"
  const askForOrganizationApp = async (page: Page, name: string) => {
    await openSettings(page, 'MCP tools')
    await settingsSectionOf(page).getByRole('button', { name: 'Add server' }).click()
    const form = settingsSectionOf(page).getByRole('form', { name: 'Add server' })
    await form.getByLabel('Name').fill(name)
    await form.getByLabel('Address').fill(unregisteredUrl)
    await inPopup(page, () => form.getByRole('button', { name: 'Sign in and add server' }).click())
    await expect(form).toContainText(organizationAppQuestion)
    await expect(form.getByRole('button', { name: 'Sign in and add server' })).toBeDisabled()
    return form
  }

  test("As an admin, I add a tool server whose provider does not register Spyria, with my organization's client: members sign in through it and its secret is never shown again", {
    tag: ['@spec-59'],
  }, async ({ page }) => {
    await logInAtFakeProvider(page.context(), accountOf('alice-admin'))
    const form = await askForOrganizationApp(page, 'Mail')
    await form.getByRole('radio', { name: 'Yes, I have them' }).check()
    await form.getByLabel('Client ID', { exact: true }).fill('fake-organization-client')
    await form.getByLabel('Client secret', { exact: true }).fill('fake-organization-client-secret')
    await inPopup(page, () => form.getByRole('button', { name: 'Sign in and add server' }).click())
    await expect(serverCardOf(page, 'Mail')).toContainText('Each member signs in')
    await expect(serverCardOf(page, 'Mail').getByRole('combobox', { name: 'What whoami does' })).toHaveValue('read')
    await expect(mainOf(page)).not.toContainText('fake-organization-client')
  })

  test("As an admin without my organization's client, I am shown the redirect URI to give the provider's admin, with the guide, and nothing is added", {
    tag: ['@spec-59'],
  }, async ({ page }) => {
    const form = await askForOrganizationApp(page, 'Mail')
    await form.getByRole('radio', { name: 'No' }).check()
    const redirectUri = `${new URL(page.url()).origin}/gateway-oauth/api/oauth/callback`
    await expect(form).toContainText('Ask your localhost admin to create the app. Its redirect URI is:')
    await expect(form.getByText(redirectUri, { exact: true })).toBeVisible()
    await expect(form.getByRole('button', { name: 'Copy the redirect URI' })).toBeVisible()
    await expect(form.getByRole('link', { name: 'How to create it' })).toHaveAttribute(
      'href',
      /docs\/features\/agents\.md#servers-that-need-your-organizations-app$/,
    )
    await expect(form.getByRole('button', { name: 'Sign in and add server' })).toBeDisabled()
    await page.getByRole('dialog', { name: 'Add server' }).press('Escape')
    await expect(settingsSectionOf(page).getByRole('list', { name: 'Servers' })).not.toContainText('Mail')
  })

  test('As a member who can manage the tools catalogue, I find Spyria’s built-in tools as the first server, folded, with what they do and nothing to edit, and GitHub as a server whose tools are ticked per role, linked both ways with GitHub settings', {
    tag: ['@spec-58'],
  }, async ({ page, browser, workerStack }) => {
    await openSettings(page, 'MCP tools')

    await test.step('lists the built-in tools first, folded to one row, then by kind with what they do, given to every role with nothing to edit, and the quality gates’ tools set in Quality gates', async () => {
      const servers = settingsSectionOf(page)
        .getByRole('list', { name: 'Servers' })
        .getByRole('listitem', {
          name: /^(Spyria|GitHub)$/,
        })
      await expect(servers).toHaveCount(2)
      await expect(servers.first()).toHaveAttribute('aria-label', 'Spyria')
      const builtIn = serverCardOf(page, 'Spyria')
      await expect(builtIn).toContainText('21 tools · 11 read · 10 write')
      await expect(builtIn).toContainText('Built in · every role has them')
      const builtInAccess = accessTo(page, 'Spyria')
      await expect(builtInAccess).toHaveCount(0)
      await openServer(page, 'Spyria')
      await expect(builtInAccess.getByRole('tablist', { name: 'Tool kinds of Spyria' }).getByRole('tab')).toHaveText([
        /^Read/,
        /^Write/,
      ])
      const readTools = builtInAccess.getByRole('table', { name: 'Read tools of Spyria' })
      await expect(readTools.getByRole('rowheader')).toHaveCount(11)
      await expect(readTools).toContainText(
        "open_pageOpens a web page in the prompting member's browser, or a file of the project in the chat's Browser tab",
      )
      for (const roleName of ['Admin', 'Member']) {
        const givenOpenPage = readTools.getByRole('checkbox', { name: `open_page for ${roleName}, always given` })
        await expect(givenOpenPage).toBeChecked()
        await expect(givenOpenPage).toBeDisabled()
      }
      await expect(builtIn.getByRole('checkbox', { disabled: false })).toHaveCount(0)
      await expect(builtIn.getByRole('button')).toHaveCount(1)
      await expect(builtIn.getByRole('button', { name: /^Spyria/ })).toHaveAttribute('aria-expanded', 'true')
      await expect(builtIn.getByRole('combobox')).toHaveCount(0)
      await builtInAccess.getByRole('tab', { name: /^Write/ }).click()
      const writeTools = builtInAccess.getByRole('table', { name: 'Write tools of Spyria' })
      await expect(writeTools.getByRole('rowheader')).toHaveCount(10)
      await expect(writeTools.getByRole('checkbox', { name: 'finish_work for Member, always given' })).toBeChecked()
      await expect(builtIn.getByRole('checkbox', { disabled: false })).toHaveCount(0)
      await writeTools.getByRole('link', { name: 'Set in Quality gates' }).first().click()
      await expect(page).toHaveURL(/\/settings\/quality-gates$/)
    })

    await openSettings(page, 'MCP tools')
    const github = serverCardOf(page, 'GitHub')
    await test.step('shows GitHub among the servers, folded, then every role given every tool until set, with nothing to edit or remove', async () => {
      await expect(github).toContainText('10 tools · 6 read · 4 write')
      await expect(github.getByRole('region', { name: 'Access to GitHub' })).toHaveCount(0)
      await openServer(page, 'GitHub')
      await expect(github.getByRole('tablist', { name: 'Tool kinds of GitHub' }).getByRole('tab')).toHaveText([
        /^Read/,
        /^Write/,
      ])
      for (const kind of ['Read', 'Write'] as const)
        await expect(await allToolsFor(page, 'Member', kind, 'GitHub')).toBeChecked()
      await expect(
        accessTo(page, 'GitHub')
          .getByRole('table', { name: 'Write tools of GitHub' })
          .getByRole('checkbox', { name: 'push_branch for Member', exact: true }),
      ).toBeChecked()
      await expect(github.getByRole('button', { name: 'Actions for GitHub' })).toHaveCount(0)
    })

    await test.step('unticks the write tools of GitHub for the Member role, so a member chooses approvals for its read tools only', async () => {
      await setAllTools(page, 'Member', 'Write', false, 'GitHub')
      const bobPage = await openPageAs(browser, workerStack, 'member-bob')
      await openProfile(bobPage, 'MCP connections')
      await chooseConnectionAction(bobPage, 'GitHub', 'Approvals')
      const approvals = approvalsOf(bobPage, 'GitHub')
      await expect(approvals.getByRole('combobox', { name: 'Approval for read_checks' })).toBeVisible()
      await expect(approvals.getByRole('combobox', { name: 'Approval for push_branch' })).toHaveCount(0)
      await bobPage.context().close()
    })

    await test.step('links to GitHub settings for its setup, which links back to Tools', async () => {
      await github.getByRole('link', { name: 'Set up in GitHub' }).click()
      await expect(page).toHaveURL(/\/settings\/github$/)
      await githubSectionOf(page).getByRole('link', { name: 'MCP tools', exact: true }).click()
      await expect(page).toHaveURL(/\/settings\/tools$/)
    })
  })
})
