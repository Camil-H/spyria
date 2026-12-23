import { execFileSync } from 'node:child_process'
import { viteUrl } from '../stack-ports'
import {
  addMachine,
  expect,
  gibibyte,
  hostsSectionOf,
  machineSectionOf,
  mainOf,
  openSettings,
  type Page,
  sidebarOf,
  hostTest as test,
  urlOf,
} from './fixtures'

test.describe('Workspace hosts', () => {
  const hostRowOf = (page: Page, hostName: string) =>
    hostsSectionOf(page).getByRole('listitem').filter({ hasText: hostName })
  const addDialogOf = (page: Page) => page.getByRole('dialog', { name: 'Add runtime host' })
  const expectRuntimesCard = async (page: Page, status: string | RegExp) => {
    await mainOf(page).getByRole('link', { name: 'Back to Workspace settings' }).click()
    const card = mainOf(page).getByRole('link', { name: 'Runtimes', exact: true })
    await expect(card).toContainText(status)
    await card.click()
  }
  const commandOf = (page: Page, dialogName = 'Add runtime host') =>
    page.getByRole('dialog', { name: dialogName }).getByRole('textbox', { name: 'Command' })

  const addHost = async (page: Page, hostName: string) => {
    await hostsSectionOf(page).getByRole('button', { name: 'Add runtime host' }).click()
    await addDialogOf(page).getByRole('textbox', { name: 'Host name' }).fill(hostName)
    await addDialogOf(page).getByRole('button', { name: 'Add' }).click()
    const command = await commandOf(page).inputValue()
    await addDialogOf(page).getByRole('button', { name: 'Close' }).click()
    return urlOf(command)
  }

  const dockerSystem = () => {
    const info = JSON.parse(execFileSync('docker', ['info', '--format', '{{json .}}']).toString())
    return {
      cpus: info.NCPU as number,
      memoryBytes: info.MemTotal as number,
      rootless: ((info.SecurityOptions ?? []) as string[]).some((option) => option.includes('rootless')),
    }
  }

  const expectOnline = async (page: Page, hostName: string) => {
    await expect(hostRowOf(page, hostName)).toContainText('Online', { timeout: 10_000 })
  }

  test.use({ runtimeHost: false })

  test.beforeEach(async ({ page }) => {
    await page.goto('/')
  })

  test.describe(() => {
    test.use({ signedInAs: 'member-bob' })

    test('As a member without the runtime hosts permission, I have no settings link and the settings URL is refused', {
      tag: ['@spec-07'],
    }, async ({ page }) => {
      await expect(sidebarOf(page).getByRole('link', { name: 'Profile' })).toBeVisible()
      await expect(sidebarOf(page).getByRole('link', { name: 'Workspace settings' })).toHaveCount(0)
      await page.goto('/w/workspace-acme/settings/runtime')
      await expect(mainOf(page).getByText('Your workspace role does not give access to this page')).toBeVisible()
      await expect(hostsSectionOf(page)).toHaveCount(0)
    })
  })

  test('As a member who can manage runtime hosts on an install that creates no hosts, I am offered only to add one by command', {
    tag: ['@spec-07', '@stage-g'],
  }, async ({ page }) => {
    await openSettings(page, 'Runtimes')
    await hostsSectionOf(page).getByRole('button', { name: 'Add runtime host' }).click()
    await expect(addDialogOf(page).getByRole('textbox', { name: 'Host name' })).toBeVisible()
    await expect(addDialogOf(page).getByRole('radiogroup', { name: 'Where it runs' })).toHaveCount(0)
    await expect(addDialogOf(page)).not.toContainText('Hosted by Spyria')
    await addDialogOf(page).getByRole('button', { name: 'Cancel' }).click()
    await expect(hostsSectionOf(page)).not.toContainText('Machine hours this month')
  })

  test('As a member who can manage runtime hosts, I add a host and get one command that replaces spyria-host and picks rootless or rooted Docker itself, and copying it reads ✓ Copied', {
    tag: ['@spec-07', '@spec-25', '@stage-g'],
  }, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await openSettings(page, 'Runtimes')
    await hostsSectionOf(page).getByRole('button', { name: 'Add runtime host' }).click()
    await addDialogOf(page).getByRole('textbox', { name: 'Host name' }).fill('Home server')
    await addDialogOf(page).getByRole('button', { name: 'Add' }).click()

    await expect(addDialogOf(page).getByRole('switch', { name: 'Rootless Docker' })).toHaveCount(0)
    await expect(addDialogOf(page)).toContainText('within 15 minutes, from the Spyria repo folder')
    const command = await commandOf(page).inputValue()
    expect(command).toMatch(new RegExp(`^curl -fsSL ${viteUrl}/host\\.sh \\| sh -s -- [A-HJ-NP-Z2-9]{8}$`))
    await expect(addDialogOf(page)).toContainText('connects out to Spyria, opens no port')
    const scriptLink = addDialogOf(page).getByRole('link', { name: 'Read the script' })
    await expect(scriptLink).toHaveAttribute('href', '/host.sh')
    const script = await (await page.request.get(`${viteUrl}/host.sh`)).text()
    expect(script).toContain('docker build -q -t spyria-host apps/host')
    expect(script).toContain('docker run -d --name spyria-host --restart unless-stopped')
    expect(script).toContain('grep -q rootless')
    expect(script).toContain('--add-host host.docker.internal:host-gateway')
    expect(script).toContain(`connect_url='${viteUrl.replace('localhost', 'host.docker.internal')}'`)
    expect(script).not.toContain(command.split(' ').at(-1) ?? '')
    await addDialogOf(page).getByRole('button', { name: 'Copy' }).click()
    await expect(addDialogOf(page).getByRole('button', { name: '✓ Copied' })).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command)

    await addDialogOf(page).getByRole('button', { name: 'Close' }).click()
    await expect(addDialogOf(page)).toHaveCount(0)
    await expect(hostRowOf(page, 'Home server')).toContainText('Waiting for the host')
    await expectRuntimesCard(page, '1 runtime host · 1 not connected')
  })

  test('As a member who can manage runtime hosts, I follow a host’s lifecycle: online with its capacity, its code working once, offline and back with its stored token, then removed after confirmation and refused', {
    tag: ['@spec-07', '@smoke'],
  }, async ({ page, hosts }) => {
    await openSettings(page, 'Runtimes')
    const url = await addHost(page, 'Home server')
    const stateDirectory = hosts.newStateDirectory()
    const firstRun = hosts.start(url, stateDirectory)
    await test.step('starting spyria-host with the displayed URL turns the row Online with its capacity', async () => {
      await expectOnline(page, 'Home server')
      const { cpus, memoryBytes, rootless } = dockerSystem()
      const cap = Math.max(1, Math.floor((memoryBytes - 2 * gibibyte) / gibibyte))
      const row = hostRowOf(page, 'Home server')
      await expect(row).toContainText(`${cpus} CPUs`)
      await expect(row).toContainText(`${(memoryBytes / gibibyte).toFixed(1)} GB`)
      await expect(row).toContainText(`0 / ${cap}`)
      await expect(row.getByText(rootless ? 'Rootless Docker' : 'Docker runs as root', { exact: true })).toBeVisible()
    })
    await test.step('a second spyria-host with the same URL is refused and the first stays online', async () => {
      const secondHost = hosts.start(url)
      expect(await secondHost.exited).not.toBe(0)
      expect(secondHost.output()).toContain('This code was already used')
      await expect(hostRowOf(page, 'Home server')).toContainText('Online')
    })
    const secondRun =
      await test.step('a stopped host goes Offline and comes back Online with its stored token', async () => {
        await firstRun.stop()
        await expect(hostRowOf(page, 'Home server')).toContainText('Offline', { timeout: 60_000 })
        await expectRuntimesCard(page, '1 runtime host · 1 not connected')
        const run = hosts.start(url, stateDirectory)
        await expectOnline(page, 'Home server')
        await expectRuntimesCard(page, /^\D*1 runtime host$/)
        return run
      })
    await test.step('removing an online host asks for confirmation, disconnects it and refuses it afterwards', async () => {
      await hostRowOf(page, 'Home server').getByRole('button', { name: 'Actions for Home server' }).click()
      await page.getByRole('menuitem', { name: 'Remove' }).click()
      const confirmation = page.getByRole('dialog', { name: 'Remove runtime host' })
      await expect(confirmation).toContainText('Home server')
      await expect(confirmation.getByRole('checkbox', { name: /Also delete its runtimes/ })).not.toBeChecked()
      await confirmation.getByRole('button', { name: 'Remove' }).click()
      await expect(hostRowOf(page, 'Home server')).toHaveCount(0)
      await expect(hostsSectionOf(page).getByText('No runtime host yet')).toBeVisible()
      expect(await secondRun.exited).not.toBe(0)
      expect(secondRun.output()).toContain('This host was removed')
    })
  })

  test('As a member who can manage runtime hosts, I see an expired code refused and marked Code expired, and New command pairs the same row and closes once it is online', {
    tag: ['@spec-07'],
  }, async ({ page, hosts, workerStack }) => {
    await openSettings(page, 'Runtimes')
    const expiredUrl = await addHost(page, 'Home server')
    await workerStack.database.$client`update runtime_hosts set claim_expires_at = now() - interval '1 second'`
    await expect(hostRowOf(page, 'Home server')).toContainText('Code expired')
    const refusedHost = hosts.start(expiredUrl)
    expect(await refusedHost.exited).not.toBe(0)
    expect(refusedHost.output()).toContain('This code has expired')

    await hostRowOf(page, 'Home server').getByRole('button', { name: 'New command' }).click()
    const freshUrl = urlOf(await commandOf(page, 'New command').inputValue())
    expect(freshUrl).not.toBe(expiredUrl)
    await expect(hostRowOf(page, 'Home server')).toContainText('Waiting for the host')
    hosts.start(freshUrl)
    await expect(page.getByRole('dialog', { name: 'New command' })).toHaveCount(0, { timeout: 10_000 })
    await expectOnline(page, 'Home server')
    await expect(hostsSectionOf(page).getByRole('listitem')).toHaveCount(1)
  })

  test('As a member who can manage runtime hosts, I see why Restart now and Try again on a created host are refused, under that host', {
    tag: ['@spec-07'],
  }, async ({ page, workerStack }) => {
    const sql = workerStack.database.$client
    await sql`
      insert into runtime_hosts (workspace_id, id, name, status, running_runtimes, created_by, created_at,
        machine_state, machine_desired_state, machine_size, machine_state_changed_at)
      values ('workspace-acme', 'host-created-busy', 'Cloud host', 'online', 0, 'member-alice', now(),
        'running', 'running', 'small', now())`
    await sql`
      insert into chats (workspace_id, id, type, visibility, owner_kind, owner_user_id, name, archived, created_at)
      values ('workspace-acme', 'chat-on-cloud-host', 'runtime', 'private', 'user', 'member-alice', 'On the cloud host',
        false, now())`
    await sql`
      insert into runtimes (workspace_id, id, chat_id, host_id, state, image, last_active_at, created_at, state_changed_at)
      values ('workspace-acme', 'runtime-starting', 'chat-on-cloud-host', 'host-created-busy', 'starting', 'spyria-agent',
        now(), now(), now())`
    await openSettings(page, 'Runtimes')
    const row = hostRowOf(page, 'Cloud host')

    await test.step('Restart now while a runtime still starts on the host shows the server’s refusal', async () => {
      await row.getByRole('button', { name: 'Actions for Cloud host' }).click()
      await page.getByRole('menuitem', { name: 'Restart now' }).click()
      await expect(row.getByRole('alert')).toHaveText('Restart a host only while it runs and no chat runs on it')
      expect((await sql`select machine_desired_state from runtime_hosts where id = 'host-created-busy'`)[0]).toEqual({
        machine_desired_state: 'running',
      })
    })

    await test.step('Try again while the machine that did not connect is still being deleted says to wait', async () => {
      await sql`
        update runtime_hosts set machine_state = 'failed', machine_desired_state = 'absent' where id = 'host-created-busy'`
      await row.getByRole('button', { name: 'Actions for Cloud host' }).click()
      await page.getByRole('menuitem', { name: 'Try again' }).click()
      await expect(row.getByRole('alert')).toHaveText(
        'The machine that did not connect is still being deleted: try again in a minute',
      )
      await expect(row).toContainText('Could not start')
    })
  })

  test('As a member who can manage runtime hosts, I see Docker runs as root or Rootless Docker badges with a tooltip, and limits that are not enforced', {
    tag: ['@spec-07', '@spec-25', '@stage-f'],
  }, async ({ page, hosts }) => {
    await openSettings(page, 'Runtimes')
    hosts.fake(await addHost(page, 'Rooted box'), { rootless: false, limitsEnforced: true })
    hosts.fake(await addHost(page, 'Rootless box'), { rootless: true, limitsEnforced: false })
    await expectOnline(page, 'Rooted box')
    await expectOnline(page, 'Rootless box')
    const rootedRow = hostRowOf(page, 'Rooted box')
    const rootlessRow = hostRowOf(page, 'Rootless box')
    await expect(rootedRow.getByText('Docker runs as root', { exact: true })).toHaveAttribute(
      'title',
      'Docker on this host runs as root: containers are isolated but the daemon has root on the host',
    )
    await expect(rootedRow.getByText('Limits not enforced')).toHaveCount(0)
    await expect(rootlessRow.getByText('Rootless Docker', { exact: true })).toHaveAttribute(
      'title',
      'Docker runs without root on this host',
    )
    await expect(rootlessRow.getByText('Limits not enforced')).toBeVisible()
    await expect(rootedRow).toContainText('4 CPUs')
    await expect(rootedRow).toContainText('8.0 GB')
    await expect(rootedRow).toContainText('0 / 6')
  })

  const addWorkspaceHost = async (page: Page) => {
    await openSettings(page, 'Runtimes')
    await hostsSectionOf(page).getByRole('button', { name: 'Add runtime host' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add runtime host' })
    await dialog.getByRole('textbox', { name: 'Host name' }).fill('Workspace box')
    await dialog.getByRole('button', { name: 'Add' }).click()
    const command = await dialog.getByRole('textbox', { name: 'Command' }).inputValue()
    await dialog.getByRole('button', { name: 'Close' }).click()
    return command
  }

  test('As a member who can manage runtime hosts, I see a machine paired without --personal and a workspace host paired with --personal refused with the restart notice', {
    tag: ['@spec-20'],
  }, async ({ page, pair }) => {
    await test.step('a machine paired without --personal', async () => {
      const machine = pair(await addMachine(page), {})
      expect(await machine.closed).toBe('This host was paired as your machine: restart spyria-host with --personal')
      await expect(machineSectionOf(page)).toContainText('Offline')
    })
    await test.step('a workspace host paired with --personal', async () => {
      const command = await addWorkspaceHost(page)
      expect(command).not.toContain('--personal')
      const host = pair(urlOf(command), { personal: true, signedIn: [] })
      expect(await host.closed).toBe('This host was paired as a workspace host: restart spyria-host without --personal')
      await expect(hostsSectionOf(page).getByRole('listitem').filter({ hasText: 'Workspace box' })).toContainText(
        'Offline',
      )
    })
  })
})
