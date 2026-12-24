import { expect, mainOf, openSettings, test } from '../fixtures'
import { billedViteUrl } from '../stack-ports'

const hostId = 'host-runtime-hours'

test.describe('Runtime hours', () => {
  test.use({ baseURL: billedViteUrl, locale: 'en-US', runtimeHost: false, warmRuntimes: false })

  test.afterEach(async ({ workerStack }) => {
    const sql = workerStack.database.$client
    await sql`delete from created_host_periods where workspace_id = 'workspace-acme' and host_id = ${hostId}`
    await sql`delete from runtime_hosts where workspace_id = 'workspace-acme' and id = ${hostId}`
    await sql`delete from workspace_plan_changes where workspace_id = 'workspace-acme'`
    await sql`
      insert into workspace_plans (workspace_id, plan, changed_at) values ('workspace-acme', 'starter', now())
      on conflict (workspace_id) do update set plan = 'starter', subscription_status = null, billing_interval = null,
        provider_subscription_id = null, current_period_start = null, current_period_end = null, seats_paid = 0,
        runtime_offer = null, runtime_limit = 'default', runtime_limit_amount = null,
        is_usage_subscription_past_due = false`
  })

  test("As an Admin, I see this month's hours of each host size against the included hours with the extra cost, and I raise the monthly limit on extra hours, which stays as I set it while extra hours are paused", {
    tag: ['@spec-53'],
  }, async ({ page, workerStack }) => {
    const sql = workerStack.database.$client
    const runtimeOffer = {
      includedHours: { small: 0.05, medium: 40, large: 10 },
      trialDays: 7,
      pricePerHour: { small: 3600, medium: 3600, large: 3600 },
      currency: 'usd',
    }
    await sql`
      insert into workspace_plans (workspace_id, plan, changed_at, subscription_status, billing_interval,
        provider_subscription_id, current_period_start, current_period_end, seats_paid, runtime_offer, runtime_limit,
        runtime_limit_amount)
      values ('workspace-acme', 'team', now(), 'active', 'month', 'sub_e2e_runtime_hours', now() - interval '1 day',
        now() + interval '29 days', 1, ${JSON.stringify(runtimeOffer)}::jsonb, 'amount', 10000)
      on conflict (workspace_id) do update set plan = excluded.plan, subscription_status = excluded.subscription_status,
        billing_interval = excluded.billing_interval, provider_subscription_id = excluded.provider_subscription_id,
        current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end,
        seats_paid = excluded.seats_paid, runtime_offer = excluded.runtime_offer, runtime_limit = excluded.runtime_limit,
        runtime_limit_amount = excluded.runtime_limit_amount`
    await sql`
      insert into runtime_hosts (workspace_id, id, name, status, running_runtimes, created_by, created_at,
        machine_state, machine_desired_state, machine_size, idle_stop_minutes, machine_state_changed_at)
      values ('workspace-acme', ${hostId}, 'Team host', 'offline', 0, 'member-alice', now() - interval '1 hour',
        'stopped', 'stopped', 'small', 60, now() - interval '1 minute')`
    await sql`delete from workspace_plan_changes where workspace_id = 'workspace-acme'`
    await sql`
      insert into workspace_plan_changes (workspace_id, changed_at, plan)
      values ('workspace-acme', now() - interval '1 day', 'team')`
    await sql`
      insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
      values ('workspace-acme', ${crypto.randomUUID()}, ${hostId}, 'small', now() - interval '7 minutes',
        now() - interval '1 minute')`

    await page.goto('/')
    await openSettings(page, 'Plan and billing')
    const smallHosts = mainOf(page).getByRole('region', { name: 'Small hosts' })
    await expect(smallHosts).toContainText('0.1 hours')
    await expect(smallHosts).toContainText('used of 0.05 hours included this month')
    await expect(smallHosts).toContainText('0.05 hours extra, $1.80 so far')
    await expect(mainOf(page)).toContainText('Extra hours cost $1.80 so far this month, of a limit of $100.00.')

    const limitForm = mainOf(page).getByRole('form', { name: 'Monthly limit on extra hours' })
    await limitForm.getByRole('spinbutton', { name: 'Limit in USD' }).fill('150')
    await limitForm.getByRole('button', { name: 'Save' }).click()
    await expect(mainOf(page)).toContainText('Extra hours cost $1.80 so far this month, of a limit of $150.00.')
    const [plan] = await sql<{ amount: number }[]>`
      select runtime_limit_amount as amount from workspace_plans where workspace_id = 'workspace-acme'`
    expect(Number(plan?.amount)).toBe(15000)

    await sql`update workspace_plans set is_usage_subscription_past_due = true where workspace_id = 'workspace-acme'`
    await page.reload()
    await expect(mainOf(page)).toContainText('Extra hours paused')
    await expect(mainOf(page)).toContainText('Extra hours cost $1.80 so far this month, of a limit of $150.00.')
    await expect(limitForm.getByRole('spinbutton', { name: 'Limit in USD' })).toHaveValue('150')
  })
})
