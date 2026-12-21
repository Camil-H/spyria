import { expect, messageContaining, newRuntimeChat, sendMessage, hostTest as test } from './fixtures'

const usedUpNotice =
  "This workspace used this month's runtime hours and its limit on extra hours. An Admin can raise the limit in Workspace settings › Plan and billing."
const hostId = 'host-runtime-hours'

test.describe('Runtime hours', () => {
  test.use({ runtimeHost: false })

  test.afterEach(async ({ workerStack }) => {
    const sql = workerStack.database.$client
    await sql`delete from created_host_periods where workspace_id = 'workspace-acme' and host_id = ${hostId}`
    await sql`delete from runtime_hosts where workspace_id = 'workspace-acme' and id = ${hostId}`
    await sql`delete from workspace_plans where workspace_id = 'workspace-acme'`
  })

  test('As a member, I am told the workspace used its runtime hours and who can raise the limit, and the stopped host stays stopped', {
    tag: ['@spec-53'],
  }, async ({ page, workerStack }) => {
    const sql = workerStack.database.$client
    const runtimeOffer = {
      hoursPerSeat: { small: 0.001, medium: 40, large: 10 },
      pricePerHour: { small: 3600, medium: 3600, large: 3600 },
      currency: 'usd',
    }
    await sql`
      insert into workspace_plans (workspace_id, plan, changed_at, subscription_status, billing_interval,
        provider_subscription_id, current_period_start, current_period_end, seats_paid, runtime_offer, runtime_limit,
        runtime_limit_amount)
      values ('workspace-acme', 'team', now(), 'active', 'month', 'sub_e2e_runtime_hours', now() - interval '1 day',
        now() + interval '29 days', 1, ${sql.json(runtimeOffer)}, 'amount', 0)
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
    await sql`
      insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
      values ('workspace-acme', ${crypto.randomUUID()}, ${hostId}, 'small', now() - interval '3 minutes',
        now() - interval '1 minute')`

    await newRuntimeChat(page, 'Hours used up')
    await sendMessage(page, 'Run the tests again')
    await expect(messageContaining(page, usedUpNotice)).toHaveCount(1)
    await expect(page.getByRole('status', { name: 'Agent is working' })).toHaveCount(0)
    const [host] = await sql<{ desired: string }[]>`
      select machine_desired_state as desired from runtime_hosts where workspace_id = 'workspace-acme' and id = ${hostId}`
    expect(host?.desired).toBe('stopped')
  })
})
