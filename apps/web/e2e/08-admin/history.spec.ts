import { expect, mainOf, openSettings, test } from '../fixtures'

const shorterWarningOf = (period: string) =>
  `Messages older than ${period} will be hidden at once and deleted 7 days later. Making the period longer before then shows them again.`

test.describe('History', () => {
  test('As an Admin, I choose how long chat history is kept: a shorter period warns me before I save it, and the period I save stays', {
    tag: ['@spec-54'],
  }, async ({ page, workerStack }) => {
    await page.goto('/')
    await openSettings(page, 'History')
    const history = mainOf(page).getByRole('region', { name: 'History' })
    const keptFor = history.getByLabel('Keep messages')
    const save = history.getByRole('button', { name: 'Save' })
    const warning = history.getByRole('note')
    await expect(history).toContainText('Messages are kept without limit.')
    await expect(keptFor).toHaveValue('without-limit')
    await expect(save).toBeDisabled()

    await keptFor.selectOption({ label: '30 days' })
    await expect(warning).toHaveText(shorterWarningOf('30 days'))
    await keptFor.selectOption({ label: 'Without limit' })
    await expect(warning).toHaveCount(0)
    await expect(save).toBeDisabled()

    await keptFor.selectOption({ label: '1 year' })
    await expect(warning).toHaveText(shorterWarningOf('1 year'))
    await save.click()
    await expect(history).toContainText('Messages are kept for 1 year.')
    await expect(save).toBeDisabled()
    await expect
      .poll(
        async () =>
          (
            await workerStack.database.$client<{ days: number | null }[]>`
              select history_days as days from workspaces where workspace_id = 'workspace-acme'`
          )[0]?.days,
      )
      .toBe(365)

    await page.reload()
    await expect(history).toContainText('Messages are kept for 1 year.')
    await expect(keptFor).toHaveValue('365')
    await keptFor.selectOption({ label: '7 years' })
    await expect(warning).toHaveCount(0)
    await keptFor.selectOption({ label: '90 days' })
    await expect(warning).toHaveText(shorterWarningOf('90 days'))
  })

  test('As an Admin on the free plan, I see that the plan keeps chat history for 90 days and that choosing it is an Enterprise Plan feature', {
    tag: ['@spec-54'],
  }, async ({ page, workerStack }) => {
    await workerStack.database.$client`
      insert into workspace_plans (workspace_id, plan, changed_at) values ('workspace-acme', 'starter', now())`
    await page.goto('/')
    await openSettings(page, 'History')
    const history = mainOf(page).getByRole('region', { name: 'History' })
    await expect(history).toContainText('Messages are kept for 90 days.')
    await expect(history.getByRole('note')).toHaveText(
      'Choosing how long messages are kept: Enterprise Plan feature. Upgrade.',
    )
    await expect(history.getByRole('link', { name: 'Upgrade.' })).toHaveAttribute('href', 'mailto:sales@example.com')
    await expect(history.getByRole('form', { name: 'History period' })).toHaveCount(0)
  })
})
