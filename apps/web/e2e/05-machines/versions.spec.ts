import {
  addMachine,
  e2eSpyriaVersion,
  expect,
  hostsSectionOf,
  machineSectionOf,
  openSettings,
  type Page,
  hostTest as test,
  urlOf,
} from './fixtures'

test.describe('Host versions', () => {
  test.use({ runtimeHost: false, signedInAs: 'member-bob' })

  test('As a member whose machine runs an out-of-date spyria-host, I see Update needed with the update command on my machine, and my host is refused with that reason instead of not registered; after updating, it reconnects', {
    tag: ['@spec-53'],
  }, async ({ page, pair }) => {
    await page.goto('/')
    const url = await addMachine(page)
    const machine = machineSectionOf(page)
    await test.step('an out-of-date host is refused with the update command as the reason', async () => {
      const outdated = pair(url, { personal: true, signedIn: [], outdated: true })
      expect(await outdated.closed).toMatch(
        /^This host is out of date: update it with curl -fsSL \S+\/host\.sh \| sh -s -- --update --personal$/,
      )
    })
    await test.step('my machine shows Update needed, and the command keeps its state volume and needs no code', async () => {
      await machine.getByRole('button', { name: 'Update needed' }).click()
      const dialog = page.getByRole('dialog', { name: 'Update needed' })
      await expect(dialog).toContainText('refused until it is updated')
      const updateCommand = await dialog.getByRole('textbox', { name: 'Command' }).inputValue()
      expect(updateCommand).toMatch(/^curl -fsSL \S+\/host\.sh \| sh -s -- --update --personal$/)
      await dialog.getByRole('button', { name: 'Close' }).click()
    })
    await test.step('an updated host reconnects and the badge goes away', async () => {
      await machine.getByRole('button', { name: 'Start' }).click()
      const start = page.getByRole('dialog', { name: 'Start my machine' })
      await start.getByRole('button', { name: 'Set up again' }).click()
      const commands = start.getByRole('textbox', { name: 'Command' })
      await expect(commands).toHaveCount(2)
      await expect(commands.last()).toHaveValue(/ sh -s -- [A-Z0-9]{8} --personal$/)
      const newCommand = await commands.last().inputValue()
      await start.getByRole('button', { name: 'Close' }).click()
      pair(urlOf(newCommand), { personal: true, signedIn: [] })
      await expect(machine).toContainText('Online')
      await expect(machine).toContainText(e2eSpyriaVersion)
      await expect(machine.getByRole('button', { name: /^Update / })).toHaveCount(0)
    })
  })
})

test.describe('Host updates from Spyria', () => {
  test.use({ runtimeHost: false })

  const outOfDateVersion = '0.9.0'
  const hostRowOf = (page: Page, hostName: string) =>
    hostsSectionOf(page).getByRole('listitem').filter({ hasText: hostName })
  const addHost = async (page: Page, hostName: string) => {
    await hostsSectionOf(page).getByRole('button', { name: 'Add runtime host' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add runtime host' })
    await dialog.getByRole('textbox', { name: 'Host name' }).fill(hostName)
    await dialog.getByRole('button', { name: 'Add' }).click()
    const command = await dialog.getByRole('textbox', { name: 'Command' }).inputValue()
    await dialog.getByRole('button', { name: 'Close' }).click()
    return urlOf(command)
  }
  const openUpdateDialog = async (page: Page, hostName: string) => {
    await expect(hostRowOf(page, hostName)).toContainText('Online')
    await hostRowOf(page, hostName).getByRole('button', { name: 'Update available' }).click()
    return page.getByRole('dialog', { name: 'Update available' })
  }

  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await openSettings(page, 'Runtimes')
  })

  test('As an Admin, I update an out-of-date runtime host from Spyria: Update now asks the host to update to this Spyria’s version and the badge goes away once it reconnects, while the command stays hidden until I ask for it', {
    tag: ['@spec-58'],
  }, async ({ page, hosts }) => {
    const host = hosts.fake(
      await addHost(page, 'Updating box'),
      {},
      { hostVersion: outOfDateVersion, protocolVersion: 8 },
    )
    const dialog = await openUpdateDialog(page, 'Updating box')
    await expect(dialog).toContainText(`This host runs ${outOfDateVersion} and Spyria is ${e2eSpyriaVersion}`)
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Update with a command instead' }).click()
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveValue(/ sh -s -- --update$/)
    await dialog.getByRole('button', { name: 'Hide the command' }).click()
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Update now' }).click()
    await expect(dialog.getByRole('button', { name: 'Updating…' })).toBeDisabled()
    await expect.poll(() => host.updateRequests).toEqual([e2eSpyriaVersion])
    host.finishUpdate()
    await expect(dialog).toHaveCount(0)
    await expect(hostRowOf(page, 'Updating box')).toContainText(e2eSpyriaVersion)
    await expect(hostRowOf(page, 'Updating box').getByRole('button', { name: /^Update / })).toHaveCount(0)
  })

  test('As an Admin whose host cannot update itself, I see why and the command to run on that machine shows', {
    tag: ['@spec-58'],
  }, async ({ page, hosts }) => {
    const reason = 'This host runs a local image: update it with the command in Spyria'
    const host = hosts.fake(
      await addHost(page, 'Local image box'),
      {},
      {
        hostVersion: outOfDateVersion,
        protocolVersion: 8,
        updateRefusal: reason,
      },
    )
    const dialog = await openUpdateDialog(page, 'Local image box')
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Update now' }).click()
    await expect(dialog.getByRole('button', { name: 'Updating…' })).toBeDisabled()
    host.finishUpdate()
    await expect(dialog.getByRole('alert')).toHaveText(reason)
    await expect(dialog.getByRole('button', { name: 'Update now' })).toBeEnabled()
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveValue(/ sh -s -- --update$/)
  })

  test('As an Admin with a host on an older protocol that updates itself, I see it takes no work until it is updated, and update it from Spyria', {
    tag: ['@spec-58'],
  }, async ({ page, hosts }) => {
    const host = hosts.fake(await addHost(page, 'Older box'), {}, { hostVersion: outOfDateVersion, protocolVersion: 6 })
    await expect(hostRowOf(page, 'Older box')).toContainText('Online')
    await hostRowOf(page, 'Older box').getByRole('button', { name: 'Update needed' }).click()
    const dialog = page.getByRole('dialog', { name: 'Update needed' })
    await expect(dialog).toContainText('takes no work until it is updated')
    await dialog.getByRole('button', { name: 'Update now' }).click()
    await expect.poll(() => host.updateRequests).toEqual([e2eSpyriaVersion])
  })
})
