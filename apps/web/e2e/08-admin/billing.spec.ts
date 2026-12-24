import { continueWith, membersSectionOf, signInThroughPopup } from '../01-access/fixtures'
import { expect, mainOf, openSettings, type Page, test } from '../fixtures'
import { openPageAs, type WorkerStack } from '../stack'
import { billedServerUrl, billedViteUrl } from '../stack-ports'

const paidSeatNotice = 'When they join, this adds a paid seat to the Team plan, charged from the start of that day.'
const billingNoticesOf = (page: Page) => page.getByRole('region', { name: 'Billing notices' })

const resetToStarter = async (workerStack: WorkerStack) => {
  const sql = workerStack.database.$client
  for (const table of ['seat_purchases', 'billing_invoices', 'billing_events', 'billing_customers', 'trial_claims'])
    await sql`delete from ${sql(table)} where workspace_id = 'workspace-acme'`
  await sql`update users set team_trial_claimed_at = null`
  await sql`
    insert into workspace_plans (workspace_id, plan, changed_at) values ('workspace-acme', 'starter', now())
    on conflict (workspace_id) do update set plan = 'starter', subscription_status = null, billing_interval = null,
      provider_subscription_id = null, trial_ends_at = null, current_period_start = null, current_period_end = null,
      seats_paid = 0, seats_at_renewal = null, grace_ends_at = null, fell_to_starter_at = null`
}

const subscriptionIdOf = async (workerStack: WorkerStack) =>
  (
    await workerStack.database.$client<{ id: string }[]>`
      select provider_subscription_id as id from workspace_plans where workspace_id = 'workspace-acme'`
  )[0]?.id ?? ''

const planCardOf = (page: Page, name: string) => mainOf(page).getByRole('region', { name, exact: true })

const startTeamTrial = async (page: Page) => {
  await openSettings(page, 'Plan and billing')
  await expect(planCardOf(page, 'Free')).toHaveAttribute('aria-current', 'true')
  await planCardOf(page, 'Team').getByRole('button', { name: 'Upgrade to Team' }).click()
  await page
    .getByRole('dialog', { name: 'Upgrade to Team' })
    .getByRole('button', { name: 'Continue to payment' })
    .click()
  await expect(page).toHaveURL(/\/settings\/billing\?checkout=done$/)
  await expect(mainOf(page).getByRole('button', { name: 'Upgrade to Team' })).toHaveCount(0)
  await expect(planCardOf(page, 'Team')).toHaveAttribute('aria-current', 'true')
}

test.describe('Plan and billing', () => {
  test.use({ baseURL: billedViteUrl, runtimeHost: false, warmRuntimes: false })

  test.beforeEach(({ workerStack }) => resetToStarter(workerStack))

  test('As an Admin, I start the Team trial: the checkout returns to Plan and billing, which shows the Team plan in its 7-day trial with its seats and the card and invoices', {
    tag: ['@spec-53'],
  }, async ({ page }) => {
    await page.goto('/')
    await startTeamTrial(page)
    const team = planCardOf(page, 'Team')
    await expect(team.getByText(/^Trial until .+, then the card is charged$/)).toBeVisible()
    await expect(team.getByText('Used seats')).toBeVisible()
    await expect(team.getByRole('button', { name: 'Buy a seat' })).toBeEnabled()
    await mainOf(page)
      .getByRole('button', { name: /Card and invoices/ })
      .click()
    await expect(page.getByRole('heading', { name: 'Billing portal' })).toBeVisible()
  })

  test('As an Admin on Team, I choose the free plan, am warned of what stops on it, and cancel in the billing account', {
    tag: ['@spec-53'],
  }, async ({ page }) => {
    await page.goto('/')
    await startTeamTrial(page)
    await planCardOf(page, 'Free').getByRole('button', { name: 'Move to the free plan' }).click()
    const dialog = page.getByRole('dialog', { name: 'Move to the free plan' })
    await expect(dialog.getByRole('alert')).toContainText('On the free plan, members beyond 5 keep their access')
    await dialog.getByRole('button', { name: 'Cancel the subscription' }).click()
    await expect(page.getByRole('heading', { name: 'Billing portal' })).toBeVisible()
  })

  test('As an Admin, I see that my payment failed, with the deadline before the workspace moves to the free plan and a way to update the card', {
    tag: ['@spec-53'],
  }, async ({ page, workerStack }) => {
    await page.goto('/')
    await startTeamTrial(page)
    const failed = await fetch(`${billedServerUrl}/test/fake-stripe/fail-payment`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscriptionId: await subscriptionIdOf(workerStack), db: workerStack.databaseName }),
    })
    expect(failed.status).toBe(204)
    await page.goto('/')
    const alert = billingNoticesOf(page).getByRole('alert')
    await expect(alert).toContainText(
      /The last payment for the Team plan failed\. Update the card before .+, or the workspace moves to the free plan\./,
    )
    await alert.getByRole('button', { name: 'Update the card' }).click()
    await expect(page.getByRole('heading', { name: 'Billing portal' })).toBeVisible()
  })

  test('As a member who can invite, I invite someone and am told it adds a paid seat; when they join, a seat is bought and the Admin is told', {
    tag: ['@spec-53'],
  }, async ({ page, browser, workerStack }) => {
    await page.goto('/')
    await startTeamTrial(page)

    await test.step('the invite says it adds a paid seat', async () => {
      await openSettings(page, 'Members and roles')
      await membersSectionOf(page).getByRole('button', { name: 'Invite member' }).click()
      const form = membersSectionOf(page).getByRole('form', { name: 'Invite member' })
      await expect(form.getByText(paidSeatNotice)).toBeVisible()
      await form.getByRole('textbox', { name: 'Email' }).fill('nina@example.com')
      await form.getByRole('button', { name: 'Invite' }).click()
      await expect(form).toHaveCount(0)
    })

    await test.step('the invitee joins and the Admin sees that a seat was bought', async () => {
      const nina = await openPageAs(browser, workerStack, null, billedViteUrl)
      await nina.goto('/')
      await signInThroughPopup(nina, () => continueWith(nina, 'nina@example.com'), 'nina@example.com')
      await expect(nina.getByRole('button', { name: 'Switch workspace' })).toContainText('Acme')
      await nina.context().close()
      await page.goto('/')
      await expect(billingNoticesOf(page).getByRole('status')).toContainText(
        'joined and a seat was bought for the Team plan.',
      )
    })
  })
})
