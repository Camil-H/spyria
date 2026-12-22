import { beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { acme, startAgentStack, waitFor } from '../testing/testing.ts'

setDefaultTimeout(30_000)

const { database, newRuntimeChat, prompt, answered, repliesTo } = await startAgentStack({ billing: 'stripe' })

const usedUpNotice =
  "This workspace used this month's runtime hours and its limit on extra hours. An Admin can raise the limit in Workspace settings › Plan and billing."
const hostId = 'host-runtime-hours'
const runtimeOffer = {
  includedHours: { small: 0.003, medium: 40, large: 10 },
  trialDays: 7,
  pricePerHour: { small: 3600, medium: 3600, large: 3600 },
  currency: 'usd',
}

beforeEach(async () => {
  const sql = database.$client
  await sql`delete from created_host_periods where workspace_id = ${acme} and host_id = ${hostId}`
  await sql`delete from runtime_hosts where workspace_id = ${acme} and id = ${hostId}`
  await sql`
    insert into workspace_plans (workspace_id, plan, changed_at, subscription_status, billing_interval,
      provider_subscription_id, current_period_start, current_period_end, seats_paid, runtime_offer, runtime_limit,
      runtime_limit_amount)
    values (${acme}, 'team', now(), 'active', 'month', 'sub_runtime_hours', now() - interval '1 day',
      now() + interval '29 days', 1, ${JSON.stringify(runtimeOffer)}::jsonb, 'amount', 0)
    on conflict (workspace_id) do update set plan = excluded.plan, subscription_status = excluded.subscription_status,
      billing_interval = excluded.billing_interval, provider_subscription_id = excluded.provider_subscription_id,
      current_period_start = excluded.current_period_start, current_period_end = excluded.current_period_end,
      seats_paid = excluded.seats_paid, runtime_offer = excluded.runtime_offer, runtime_limit = excluded.runtime_limit,
      runtime_limit_amount = excluded.runtime_limit_amount`
  await sql`
    insert into runtime_hosts (workspace_id, id, name, status, running_runtimes, created_by, created_at,
      machine_state, machine_desired_state, machine_size, idle_stop_minutes, machine_state_changed_at)
    values (${acme}, ${hostId}, 'Team host', 'offline', 0, 'member-alice', now() - interval '1 hour',
      'stopped', 'stopped', 'small', 60, now() - interval '1 minute')`
  await sql`delete from workspace_plan_changes where workspace_id = ${acme}`
  await sql`
    insert into workspace_plan_changes (workspace_id, changed_at, plan) values (${acme}, now() - interval '1 day', 'team')`
  await sql`
    insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
    values (${acme}, ${crypto.randomUUID()}, ${hostId}, 'small', now() - interval '3 minutes', now() - interval '1 minute')`
})

const desiredStateOfHost = async () =>
  (
    await database.$client<{ desired: string }[]>`
      select machine_desired_state as desired from runtime_hosts where workspace_id = ${acme} and id = ${hostId}`
  )[0]?.desired

test('with billing on, a prompt in a workspace that used its runtime hours gets the notice naming who can raise the limit, and the host stays stopped', async () => {
  const promptId = await prompt(await newRuntimeChat(), 'Run the tests again')
  await answered(promptId)
  expect(await repliesTo(promptId)).toEqual([{ kind: 'notice', body: usedUpNotice }])
  expect(await desiredStateOfHost()).toBe('stopped')
})

test('with billing on, the runtime sweep of the job worker stops a running host whose size used its hours', async () => {
  await database.$client`
    update runtime_hosts set machine_state = 'running', machine_desired_state = 'running'
    where workspace_id = ${acme} and id = ${hostId}`
  await database.$client`delete from jobs where workspace_id = ${acme} and type = 'runtime.sweep'`
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
    values (${acme}, ${crypto.randomUUID()}, 'runtime.sweep', '{}', now(), 0, 'queued')`
  await waitFor(async () => (await desiredStateOfHost()) === 'stopped', 15_000)
})
