import { addMachine, expect, machineSectionOf, hostTest as test, urlOf } from './fixtures'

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
      expect(await outdated.closed).toMatch(/^This host is out of date: update it with docker /)
    })
    await test.step('my machine shows Update needed, and the command keeps its state volume and needs no code', async () => {
      await machine.getByRole('button', { name: 'Update needed' }).click()
      const dialog = page.getByRole('dialog', { name: 'Update needed' })
      await expect(dialog).toContainText('refused until it is updated')
      const updateCommand = await dialog.getByRole('textbox', { name: 'Command' }).inputValue()
      expect(updateCommand).toContain('docker rm -f spyria-host')
      expect(updateCommand).not.toContain('docker volume rm')
      expect(updateCommand).toMatch(/ spyria-host --personal https?:\/\/[^/]+$/)
      await dialog.getByRole('button', { name: 'Close' }).click()
    })
    await test.step('an updated host reconnects and the badge goes away', async () => {
      await machine.getByRole('button', { name: 'Start' }).click()
      const start = page.getByRole('dialog', { name: 'Start my machine' })
      await start.getByRole('button', { name: 'Set up again' }).click()
      const commands = start.getByRole('textbox', { name: 'Command' })
      await expect(commands).toHaveCount(2)
      await expect(commands.last()).toHaveValue(/\/h\/[A-Z0-9]{8}\b/)
      const newCommand = await commands.last().inputValue()
      await start.getByRole('button', { name: 'Close' }).click()
      pair(urlOf(newCommand), { personal: true, signedIn: [] })
      await expect(machine).toContainText('Online')
      await expect(machine).toContainText('e2e')
      await expect(machine.getByRole('button', { name: /^Update / })).toHaveCount(0)
    })
  })
})

test.describe('Host updates from Spyria', () => {
  test.use({ runtimeHost: false, signedInAs: 'member-bob' })

  test('As a member whose machine runs an older spyria-host that updates itself, I update it from my profile and it is told to replace itself with the host image of this Spyria', {
    tag: ['@spec-61'],
  }, async ({ page, pair }) => {
    await page.goto('/')
    const url = await addMachine(page)
    const machine = machineSectionOf(page)
    const host = pair(url, { personal: true, signedIn: [], selfUpdating: true })
    await expect(machine).toContainText('Online')
    await machine.getByRole('button', { name: 'Update available' }).click()
    const dialog = page.getByRole('dialog', { name: 'Update available' })
    await expect(dialog).toContainText('This host runs 0.9.0 and Spyria is e2e.')
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toHaveValue(/docker rm -f spyria-host/)
    await dialog.getByRole('button', { name: 'Update host' }).click()
    await expect(dialog.getByRole('status')).toContainText('Updating to e2e.')
    await expect.poll(() => host.updateImages()).toEqual([expect.stringMatching(/\/spyria-host@sha256:[a-f0-9]{64}$/)])
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(machine.getByRole('button', { name: 'Updating' })).toBeVisible()
  })

  test('As a member whose machine cannot update itself, I see only the command to run on it', {
    tag: ['@spec-61'],
  }, async ({ page, pair }) => {
    await page.goto('/')
    const url = await addMachine(page)
    const machine = machineSectionOf(page)
    pair(url, { personal: true, signedIn: [], outdated: true })
    await machine.getByRole('button', { name: 'Update needed' }).click()
    const dialog = page.getByRole('dialog', { name: 'Update needed' })
    await expect(dialog.getByRole('textbox', { name: 'Command' })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Update host' })).toHaveCount(0)
  })
})
