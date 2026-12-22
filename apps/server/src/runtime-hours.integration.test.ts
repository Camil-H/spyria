import { afterAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import type { ServerTransaction } from '@rocicorp/zero'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import {
  billingCheckoutPath,
  billingJobTypes,
  billingPath,
  billingRuntimeLimitPath,
  createBillingJobs,
  type RuntimeOffer,
  RuntimeReportsRefused,
} from '@spyria/billing/server'
import { saveWorkspacePlan } from '@spyria/db/server-writes'
import { schema } from '@spyria/db/zero'
import type { Job } from '@spyria/db/zero-queries'
import { chatId, defaultDeployment } from '@spyria/kernel'
import {
  createRuntimeJobs,
  createRuntimeTransactor,
  ensureRuntimeRunning,
  hostUpdateCommandOf,
} from '@spyria/runtime/server'
import { createApp } from './app.ts'
import { setWorkspacePlanByOperator } from './operator/instance-workspaces.ts'
import { createRuntimeHostGateway } from './runtime-hosts/gateway.ts'
import { createFakeBillingProvider } from './testing/fake-billing-provider.ts'
import { createdHostSettingsFor, createFakeMachineCloud } from './testing/fake-machine-cloud.ts'
import {
  acme,
  alice,
  aliceInAcme,
  bob,
  failedWith,
  openSharedTestApp,
  rejectionOf,
  requestMutation,
  sessionTokenOf,
  testAuthSettings,
  testSecretsKeyring,
  testSpyriaAgentImage,
} from './testing/testing.ts'

setDefaultTimeout(30_000)

const { database } = await openSharedTestApp()
const zeroDatabase = zeroDrizzle(schema, database)
const fakeStripe = createFakeBillingProvider()
const fakeCloud = createFakeMachineCloud()
const createdHosts = createdHostSettingsFor(fakeCloud.machineCloud, 3)
const gateway = createRuntimeHostGateway({
  secretsKeyring: testSecretsKeyring,
  databases: () => [database],
  hostUpdateCommandOf: hostUpdateCommandOf({ deployment: defaultDeployment, origin: testAuthSettings.appOrigin }),
})
const app = createApp({
  database,
  ...testAuthSettings,
  billing: 'stripe',
  billingProvider: fakeStripe.provider,
  billingEvents: fakeStripe.verifier,
  runtimeHosts: gateway,
  createdHosts,
})
const transact = <Result>(work: (tx: ServerTransaction) => Promise<Result>) => zeroDatabase.transaction(work)
const billingJobs = createBillingJobs({
  provider: fakeStripe.provider,
  hostsOf: () => ({ stopCreated: async () => {}, removeCreated: async () => {} }),
})
const runBillingJob = (type: keyof typeof billingJobs) => billingJobs[type]({ workspaceId: acme, transact })
const runtimeJobs = createRuntimeJobs(gateway.sandboxProvider, {
  currentImage: testSpyriaAgentImage,
  createdHosts,
  billing: 'stripe',
})
const runtimeJob = (type: keyof typeof runtimeJobs, payload: Record<string, unknown> = {}) =>
  runtimeJobs[type]({ workspaceId: acme, payload, isLastAttempt: false, isRetry: false, transact } satisfies Job)

const tinyOffer = (smallHours: number): RuntimeOffer => ({
  includedHours: { small: smallHours, medium: 300, large: 300 },
  trialDays: 7,
  pricePerHour: { small: 3600, medium: 3600, large: 3600 },
  currency: 'usd',
})

beforeEach(async () => {
  await openSharedTestApp()
  fakeStripe.reset()
  fakeCloud.reset()
  await database.$client`
    insert into workspace_plans (workspace_id, plan, changed_at) values (${acme}, 'starter', now())
    on conflict (workspace_id) do update set plan = excluded.plan`
  await database.$client`delete from workspace_plan_changes where workspace_id = ${acme}`
  await database.$client`
    insert into workspace_plan_changes (workspace_id, changed_at, plan) values (${acme}, '2000-01-01', 'starter')`
})
afterAll(() => gateway.close())

const requestAs = async (userId: string, method: 'GET' | 'POST', path: string, body?: object) => {
  const response = await app.request(path, {
    method,
    headers: {
      authorization: `Bearer ${await sessionTokenOf(database, acme, userId)}`,
      'content-type': 'application/json',
    },
    ...(body && { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null }
}

const checkoutTeam = async ({ isPaid, startedAt }: { isPaid: boolean; startedAt: Date }) => {
  expect((await requestAs(alice, 'POST', billingCheckoutPath, { offer: 'team-monthly' })).status).toBe(200)
  const subscriptionId = fakeStripe.completeCheckout(undefined, startedAt)
  if (isPaid) fakeStripe.pay(subscriptionId)
  expect((await fakeStripe.deliver(app, 'checkout.session.completed', subscriptionId)).body.outcome).toBe('applied')
  return subscriptionId
}

const returnToTeam = () => checkoutTeam({ isPaid: true, startedAt: new Date() })

const startTeam = async ({ isPaid, startedAt = new Date() }: { isPaid: boolean; startedAt?: Date }) => {
  const subscriptionId = await checkoutTeam({ isPaid, startedAt })
  await database.$client`
    update workspace_plan_changes set changed_at = least(${startedAt.toISOString()}::timestamptz, now() - interval '2 days')
    where workspace_id = ${acme} and plan = 'team'`
  return subscriptionId
}

const setLimit = (limit: object, userId = alice) => requestAs(userId, 'POST', billingRuntimeLimitPath, { limit })

const createdHost = async (size = 'small') => {
  const { status, body } = await requestAs(alice, 'POST', '/api/runtime-hosts/created', {
    name: `${size} host`,
    size,
    idleStopMinutes: 60,
  })
  expect(status).toBe(201)
  return String(body?.id)
}
const reconcile = async (hostId: string) => {
  const nextReconcile = async () =>
    (
      await database.$client<{ payload: Record<string, unknown> }[]>`
        delete from jobs where type = 'runtime.machine_reconcile' and state = 'queued' and payload->>'hostId' = ${hostId}
        returning payload`
    )[0]?.payload
  await nextReconcile()
  await runtimeJob('runtime.machine_reconcile', { hostId })
  for (let next = await nextReconcile(); next; next = await nextReconcile())
    await runtimeJob('runtime.machine_reconcile', next)
}
const stoppedHost = async (size = 'small') => {
  const hostId = await createdHost(size)
  await reconcile(hostId)
  await database.$client`update runtime_hosts set machine_desired_state = 'stopped' where id = ${hostId}`
  await reconcile(hostId)
  await database.$client`delete from created_host_periods where host_id = ${hostId}`
  return hostId
}
const hostRow = async (hostId: string) =>
  (
    await database.$client<{ machineState: string; machineDesiredState: string }[]>`
      select machine_state as "machineState", machine_desired_state as "machineDesiredState"
      from runtime_hosts where id = ${hostId}`
  )[0]
const ranFor = (hostId: string, size: string, from: string, to: string) =>
  database.$client`
    insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
    values (${acme}, ${crypto.randomUUID()}, ${hostId}, ${size}, now() - ${from}::interval, now() - ${to}::interval)`

const newRuntimeChat = async () => {
  const id = `chat-${crypto.randomUUID()}`
  await database.$client`
    insert into chats (workspace_id, id, type, visibility, owner_kind, owner_user_id, name, local_session, harness, archived, created_at)
    values (${acme}, ${id}, 'runtime', 'private', 'user', ${alice}, 'Runtime chat', false, null, false, now())`
  await database.$client`
    insert into chat_participants (workspace_id, chat_id, user_id, role_id) values (${acme}, ${id}, ${alice}, 'owner')`
  return chatId(id)
}
const ensure = async (billing: 'off' | 'stripe' = 'stripe') => {
  const chatToRun = await newRuntimeChat()
  return zeroDatabase.transaction((tx) =>
    ensureRuntimeRunning(
      { transactor: createRuntimeTransactor(tx, billing), spyriaAgentImage: testSpyriaAgentImage },
      { workspaceId: acme, chatId: chatToRun, id: crypto.randomUUID(), now: Date.now() },
    ),
  )
}
const usageSubscriptionOfAcme = async () =>
  (
    await database.$client<{ usageSubscriptionId: string | null }[]>`
      select usage_subscription_id as "usageSubscriptionId" from workspace_plans where workspace_id = ${acme}`
  )[0]?.usageSubscriptionId
const runtimeHoursOfAcme = async () => {
  const { body } = await requestAs(alice, 'GET', billingPath)
  return (body?.plan as { runtimeHours: Record<string, unknown> | null } | undefined)?.runtimeHours ?? null
}

test('As an Admin on Team, past the allowance and my limit no host of that size starts and a running one stops; raising the limit lets it start again', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  expect(await setLimit({ kind: 'amount', amount: 50 }, bob)).toMatchObject({ status: 403 })
  expect(await setLimit({ kind: 'amount', amount: 50 })).toMatchObject({ status: 200 })
  const hostId = await stoppedHost()
  await ranFor(hostId, 'small', '70 seconds', '0 seconds')

  expect(await runtimeHoursOfAcme()).toMatchObject({
    isTrial: false,
    limit: { kind: 'amount', amount: 50 },
    limitAmount: 50,
    usedUpSizes: ['small'],
    sizes: [
      { size: 'small', allowanceSeconds: 10, extraSeconds: expect.any(Number) },
      { size: 'medium', allowanceSeconds: 300 * 3600, extraSeconds: 0 },
      { size: 'large', allowanceSeconds: 300 * 3600, extraSeconds: 0 },
    ],
  })
  expect(await ensure()).toMatchObject({ failure: 'no_host', hostWake: 'hours_used_up' })
  expect(await hostRow(hostId)).toMatchObject({ machineState: 'stopped', machineDesiredState: 'stopped' })
  expect(
    await requestMutation(app, database, aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId }),
  ).toEqual(
    failedWith(
      "This workspace used this month's hours of this host size and its limit on extra hours: an Admin can raise the limit in Workspace settings › Plan and billing",
    ),
  )
  expect(
    await requestAs(alice, 'POST', '/api/runtime-hosts/created', {
      name: 'Another',
      size: 'small',
      idleStopMinutes: 60,
    }),
  ).toMatchObject({ status: 403, body: { error: 'runtime_hours_used_up' } })

  expect(await setLimit({ kind: 'none' })).toMatchObject({ status: 200 })
  expect(await ensure()).toMatchObject({ hostWake: 'starting' })
  await reconcile(hostId)
  expect(await hostRow(hostId)).toMatchObject({ machineState: 'running', machineDesiredState: 'running' })

  expect(await setLimit({ kind: 'amount', amount: 0 })).toMatchObject({ status: 200 })
  await runtimeJob('runtime.sweep')
  expect((await hostRow(hostId))?.machineDesiredState).toBe('stopped')
})

test('As an Admin, a size with hours left still starts while another size is used up, since a size never uses another size’s hours', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  expect(await setLimit({ kind: 'amount', amount: 0 })).toMatchObject({ status: 200 })
  const small = await stoppedHost('small')
  await ranFor(small, 'small', '70 seconds', '0 seconds')
  expect(
    await requestAs(alice, 'POST', '/api/runtime-hosts/created', {
      name: 'Medium',
      size: 'medium',
      idleStopMinutes: 60,
    }),
  ).toMatchObject({ status: 201 })
  expect((await runtimeHoursOfAcme())?.usedUpSizes).toEqual(['small'])
})

test('in the Team trial, each size is capped at 7 days of its included hours with no extra, whatever the limit, and nothing is billed for runtime hours', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.3))
  const startedAt = new Date(Date.now() - 10 * 60_000)
  await startTeam({ isPaid: false, startedAt })
  const hostId = await stoppedHost()
  const monthDays = new Date(Date.UTC(startedAt.getUTCFullYear(), startedAt.getUTCMonth() + 1, 0)).getUTCDate()
  const trialAllowance = Math.floor(0.3 * 3600 * (7 / monthDays))
  expect(await runtimeHoursOfAcme()).toMatchObject({ isTrial: true, usedUpSizes: [] })
  expect((await runtimeHoursOfAcme())?.sizes).toEqual(
    expect.arrayContaining([expect.objectContaining({ size: 'small', allowanceSeconds: trialAllowance })]),
  )

  await ranFor(hostId, 'small', '9 minutes', '1 minute')
  expect(await setLimit({ kind: 'none' })).toMatchObject({ status: 200 })
  expect(await runtimeHoursOfAcme()).toMatchObject({
    isTrial: true,
    extraCost: 0,
    limitAmount: 0,
    usedUpSizes: ['small'],
  })
  expect(await ensure()).toMatchObject({ failure: 'no_host', hostWake: 'trial_hours_used_up' })
  expect((await hostRow(hostId))?.machineDesiredState).toBe('stopped')
  expect(
    await requestMutation(app, database, aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId }),
  ).toEqual(
    failedWith(
      'This workspace used the hours of this host size included in its Team trial: more come with the first paid month',
    ),
  )

  await runBillingJob(billingJobTypes.usageSubscription)
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.usageSubscriptions).toEqual([])
  expect(fakeStripe.runtimeReports).toEqual([])
})

const reportRowsOfAcme = () =>
  database.$client<{ day: Date; size: string; seconds: number }[]>`
    select day, size, seconds from runtime_usage_reports where workspace_id = ${acme} order by day, size`

const yesterdayAt = (hours: number) => {
  const today = new Date()
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 1, hours))
}

test("the daily report sends yesterday's extra hours of each size to that size's meter once, and run again reports nothing twice", async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  const subscriptionId = await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  expect(fakeStripe.usageSubscriptions).toEqual([
    expect.objectContaining({
      workspaceId: acme,
      paymentMethodOfSubscription: subscriptionId,
      idempotencyKey: `usage-subscription-${subscriptionId}`,
    }),
  ])
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''
  const hostId = await stoppedHost()
  await database.$client`
    insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
    values (${acme}, ${crypto.randomUUID()}, ${hostId}, 'small', ${yesterdayAt(10).toISOString()}, ${yesterdayAt(11).toISOString()})`

  await runBillingJob(billingJobTypes.sweep)
  const customerId = fakeStripe.customers[0]?.id ?? ''
  const day = yesterdayAt(0)
  expect(fakeStripe.runtimeReports).toEqual([
    {
      customerId,
      size: 'small',
      seconds: 3600 - 10,
      at: new Date(day.getTime() + 24 * 3600_000 - 1000),
      identifier: `runtime-usage-${acme}-${day.toISOString().slice(0, 10)}-small`,
    },
  ])
  const rows = [...(await reportRowsOfAcme())].map((row) => ({ ...row, day: new Date(row.day) }))
  expect(rows).toEqual([
    { day, size: 'large', seconds: 0 },
    { day, size: 'medium', seconds: 0 },
    { day, size: 'small', seconds: 3590 },
  ])

  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.runtimeReports).toHaveLength(1)
  expect(await reportRowsOfAcme()).toHaveLength(3)

  expect((await fakeStripe.deliver(app, 'customer.subscription.updated', usageSubscriptionId)).body.outcome).toBe(
    'applied',
  )
  expect(fakeStripe.cancellations).toEqual([])
  expect(fakeStripe.cancellations).toEqual([])

  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(app, 'customer.subscription.deleted', subscriptionId)
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.cancellations).toEqual([])
  await database.$client`
    update runtime_usage_reports set sent_at = sent_at - interval '2 hours' where workspace_id = ${acme}`
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.cancellations).toEqual([{ subscriptionId: usageSubscriptionId, refund: false, invoiceNow: true }])
  expect(
    (await database.$client`select usage_subscription_id as id from workspace_plans where workspace_id = ${acme}`)[0]
      ?.id,
  ).toBeNull()
})

test('a member without billing.manage cannot read or set the runtime hours, and the limit is refused outside a live Team plan', async () => {
  expect(await setLimit({ kind: 'none' })).toMatchObject({ status: 409, body: { error: 'no_subscription' } })
  await startTeam({ isPaid: true })
  expect(await requestAs(bob, 'GET', billingPath)).toMatchObject({ status: 403 })
  expect(await setLimit({ kind: 'amount', amount: -5 })).toMatchObject({
    status: 400,
    body: { error: 'runtime_limit_not_valid' },
  })
})

test('when the workspace is erased, the hours it ran since the last daily report are reported, and the usage subscription is canceled an hour later, once Stripe counted them, before the Team subscription', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  const subscriptionId = await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''
  const hostId = await stoppedHost()
  await ranFor(hostId, 'small', '70 seconds', '0 seconds')
  const today = new Date(new Date().setUTCHours(0, 0, 0, 0))

  const firstRun = await runBillingJob(billingJobTypes.cancelForDeletion)
  expect((firstRun as { retryInMilliseconds: number } | undefined)?.retryInMilliseconds).toBeGreaterThan(59 * 60_000)
  expect(fakeStripe.runtimeReports.map(({ identifier, seconds }) => ({ identifier, seconds }))).toEqual([
    { identifier: `runtime-usage-${acme}-${today.toISOString().slice(0, 10)}-small`, seconds: 60 },
  ])
  expect(fakeStripe.cancellations).toEqual([])

  await database.$client`
    update runtime_usage_reports set sent_at = sent_at - interval '2 hours' where workspace_id = ${acme}`
  expect(await runBillingJob(billingJobTypes.cancelForDeletion)).toBeUndefined()
  expect(fakeStripe.runtimeReports).toHaveLength(1)
  expect(fakeStripe.cancellations).toEqual([
    { subscriptionId: usageSubscriptionId, refund: false, invoiceNow: true },
    { subscriptionId, refund: false },
  ])
})

test('with billing off, the hours of a Team plan kept from when billing was on are not enforced: a host wakes and the sweep leaves it running', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  expect(await setLimit({ kind: 'amount', amount: 0 })).toMatchObject({ status: 200 })
  const hostId = await stoppedHost()
  await ranFor(hostId, 'small', '70 seconds', '0 seconds')
  expect(await ensure('stripe')).toMatchObject({ hostWake: 'hours_used_up' })

  expect(await ensure('off')).toMatchObject({ hostWake: 'starting' })
  await reconcile(hostId)
  const unbilledRuntimeJobs = createRuntimeJobs(gateway.sandboxProvider, {
    currentImage: testSpyriaAgentImage,
    createdHosts,
  })
  await unbilledRuntimeJobs['runtime.sweep']({
    workspaceId: acme,
    payload: {},
    isLastAttempt: false,
    isRetry: false,
    transact,
  } satisfies Job)
  expect(await hostRow(hostId)).toMatchObject({ machineState: 'running', machineDesiredState: 'running' })
})

test('when an operator moves a Team workspace to another plan, the running host goes on under the new plan, whose hours are not billed, and the usage subscription stays open while the Team subscription does', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const hostId = await createdHost()
  await reconcile(hostId)
  expect(await hostRow(hostId)).toMatchObject({ machineState: 'running' })
  expect(
    await setWorkspacePlanByOperator(database, { workspaceId: acme, confirmedName: 'Acme' }, { plan: 'enterprise' }),
  ).toMatchObject({ status: 'set' })

  const changes = await database.$client<{ plan: string }[]>`
    select plan from workspace_plan_changes where workspace_id = ${acme} order by changed_at`
  expect(changes.map(({ plan }) => plan)).toEqual(['starter', 'team', 'enterprise'])
  const periods = await database.$client`
    select 1 from created_host_periods where workspace_id = ${acme} and host_id = ${hostId} and stopped_at is null`
  expect(periods).toHaveLength(1)
  await runBillingJob(billingJobTypes.sweep)
  await database.$client`
    update runtime_usage_reports set sent_at = sent_at - interval '2 hours' where workspace_id = ${acme}`
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.cancellations).toEqual([])
})

test('when a workspace that left Team is erased, only the seconds a run spent on Team are reported', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  const subscriptionId = await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const hostId = await stoppedHost()
  await ranFor(hostId, 'small', '130 seconds', '0 seconds')
  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(app, 'customer.subscription.deleted', subscriptionId)
  await database.$client`
    update workspace_plan_changes set changed_at = now() - interval '60 seconds'
    where workspace_id = ${acme} and plan = 'starter' and changed_at > now() - interval '1 hour'`

  await runBillingJob(billingJobTypes.cancelForDeletion)
  expect(fakeStripe.runtimeReports.map(({ seconds }) => seconds)).toEqual([70 - 10])
})

test('a meter event Stripe refuses does not hold back the sizes after it, and only it is sent again', async () => {
  fakeStripe.setRuntimeOffer({ ...tinyOffer(0.003), includedHours: { small: 0.003, medium: 300, large: 0.003 } })
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const hostId = await stoppedHost()
  for (const size of ['small', 'large'])
    await database.$client`
      insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
      values (${acme}, ${crypto.randomUUID()}, ${hostId}, ${size}, ${yesterdayAt(10).toISOString()}, ${yesterdayAt(11).toISOString()})`

  fakeStripe.failRuntimeReportsOf('large')
  expect(await rejectionOf(runBillingJob(billingJobTypes.sweep))).toBeInstanceOf(RuntimeReportsRefused)
  expect(fakeStripe.runtimeReportSends.map(({ size, seconds }) => ({ size, seconds }))).toEqual([
    { size: 'small', seconds: 3590 },
  ])

  fakeStripe.failRuntimeReportsOf(null)
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.runtimeReportSends.map(({ size, seconds }) => ({ size, seconds }))).toEqual([
    { size: 'small', seconds: 3590 },
    { size: 'large', seconds: 3590 },
  ])
  const unsent = await database.$client`
    select 1 from runtime_usage_reports where workspace_id = ${acme} and sent_at is null`
  expect(unsent).toHaveLength(0)
})

test('when the workspace is erased and Stripe refuses a meter event, its subscriptions stay open and the job fails until Stripe takes it', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  const subscriptionId = await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''
  const hostId = await stoppedHost()
  await ranFor(hostId, 'small', '70 seconds', '0 seconds')
  fakeStripe.failRuntimeReportsOf('small')

  expect(await rejectionOf(runBillingJob(billingJobTypes.cancelForDeletion))).toBeInstanceOf(RuntimeReportsRefused)
  expect(fakeStripe.runtimeReports).toEqual([])
  expect(fakeStripe.cancellations).toEqual([])

  fakeStripe.failRuntimeReportsOf(null)
  await runBillingJob(billingJobTypes.cancelForDeletion)
  expect(fakeStripe.runtimeReports.map(({ seconds }) => seconds)).toEqual([60])
  await database.$client`
    update runtime_usage_reports set sent_at = sent_at - interval '2 hours' where workspace_id = ${acme}`
  expect(await runBillingJob(billingJobTypes.cancelForDeletion)).toBeUndefined()
  expect(fakeStripe.cancellations).toEqual([
    { subscriptionId: usageSubscriptionId, refund: false, invoiceNow: true },
    { subscriptionId, refund: false },
  ])
})

test('As an Admin, Restart now is refused for a host whose size used its hours and limit, and the host keeps running', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  expect(await setLimit({ kind: 'amount', amount: 0 })).toMatchObject({ status: 200 })
  const hostId = await createdHost()
  await reconcile(hostId)
  await ranFor(hostId, 'small', '70 seconds', '50 seconds')
  expect(
    await requestMutation(app, database, aliceInAcme, 'runtime.restartCreatedHost', { workspaceId: acme, hostId }),
  ).toEqual(
    failedWith(
      "This workspace used this month's hours of this host size and its limit on extra hours: an Admin can raise the limit in Workspace settings › Plan and billing",
    ),
  )
  expect(await hostRow(hostId)).toMatchObject({ machineState: 'running', machineDesiredState: 'running' })
})

const yesterdaysSmallRun = async () => {
  const hostId = await stoppedHost()
  await database.$client`
    insert into created_host_periods (workspace_id, id, host_id, size, started_at, stopped_at)
    values (${acme}, ${crypto.randomUUID()}, ${hostId}, 'small', ${yesterdayAt(10).toISOString()}, ${yesterdayAt(11).toISOString()})`
}
const queuedReportSends = () =>
  database.$client`
    select 1 from jobs where workspace_id = ${acme} and type = ${billingJobTypes.sendRuntimeReports} and state = 'queued'`

test('a meter event whose answer was lost is sent again within the hour with the same identifier, so Stripe counts it once', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  await yesterdaysSmallRun()

  fakeStripe.failRuntimeReportsOf('small', 'lost')
  expect(await rejectionOf(runBillingJob(billingJobTypes.sweep))).toBeInstanceOf(RuntimeReportsRefused)
  expect(await queuedReportSends()).toHaveLength(1)

  fakeStripe.failRuntimeReportsOf(null)
  await runBillingJob(billingJobTypes.sendRuntimeReports)
  const [first, second] = fakeStripe.runtimeReportSends
  expect(fakeStripe.runtimeReportSends).toHaveLength(2)
  expect(second?.identifier).toBe(first?.identifier ?? '')
  expect(fakeStripe.runtimeReports).toHaveLength(1)
})

test('a meter event whose answer was lost is not sent again once Stripe would count it twice, and the job logs it for the operator', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  await yesterdaysSmallRun()
  fakeStripe.failRuntimeReportsOf('small', 'lost')
  expect(await rejectionOf(runBillingJob(billingJobTypes.sweep))).toBeInstanceOf(RuntimeReportsRefused)

  await database.$client`
    update runtime_usage_reports set attempted_at = attempted_at - interval '24 hours' where workspace_id = ${acme}`
  fakeStripe.failRuntimeReportsOf(null)
  await runBillingJob(billingJobTypes.sendRuntimeReports)
  expect(fakeStripe.runtimeReportSends).toHaveLength(1)
  const unsent = await database.$client`
    select 1 from runtime_usage_reports where workspace_id = ${acme} and sent_at is null`
  expect(unsent).toHaveLength(0)
})

test('a meter event whose answer was lost and that Stripe then refuses is still not sent again once Stripe would count it twice', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  await yesterdaysSmallRun()
  fakeStripe.failRuntimeReportsOf('small', 'lost')
  expect(await rejectionOf(runBillingJob(billingJobTypes.sweep))).toBeInstanceOf(RuntimeReportsRefused)
  fakeStripe.failRuntimeReportsOf('small', 'refused')
  expect(await rejectionOf(runBillingJob(billingJobTypes.sendRuntimeReports))).toBeInstanceOf(RuntimeReportsRefused)
  const attempted = await database.$client`
    select 1 from runtime_usage_reports where workspace_id = ${acme} and sent_at is null and attempted_at is not null`
  expect(attempted).toHaveLength(1)

  await database.$client`
    update runtime_usage_reports set attempted_at = attempted_at - interval '24 hours' where workspace_id = ${acme}`
  fakeStripe.failRuntimeReportsOf(null)
  await runBillingJob(billingJobTypes.sendRuntimeReports)
  expect(fakeStripe.runtimeReportSends).toHaveLength(1)
})

test('a meter event Stripe refuses is retried every hour for as long as it refuses, since Stripe never counted it', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  await yesterdaysSmallRun()
  fakeStripe.failRuntimeReportsOf('small')
  expect(await rejectionOf(runBillingJob(billingJobTypes.sweep))).toBeInstanceOf(RuntimeReportsRefused)
  expect(await rejectionOf(runBillingJob(billingJobTypes.sendRuntimeReports))).toBeInstanceOf(RuntimeReportsRefused)
  expect(await queuedReportSends()).toHaveLength(1)
  const resendable = await database.$client`
    select 1 from runtime_usage_reports where workspace_id = ${acme} and sent_at is null and attempted_at is null`
  expect(resendable).toHaveLength(1)

  fakeStripe.failRuntimeReportsOf(null)
  await runBillingJob(billingJobTypes.sendRuntimeReports)
  expect(fakeStripe.runtimeReports.map(({ size }) => size)).toEqual(['small'])
})

test('when an Admin cancels the subscription of extra hours in Stripe, the next one is created so extra hours stay billed', async () => {
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''

  fakeStripe.cancel(usageSubscriptionId)
  expect((await fakeStripe.deliver(app, 'customer.subscription.deleted', usageSubscriptionId)).body.outcome).toBe(
    'applied',
  )
  await runBillingJob(billingJobTypes.usageSubscription)
  expect(fakeStripe.usageSubscriptions).toHaveLength(2)
  const secondId = fakeStripe.usageSubscriptions[1]?.id ?? ''
  expect(secondId).not.toBe(usageSubscriptionId)
  expect(await usageSubscriptionOfAcme()).toBe(secondId)

  fakeStripe.cancel(secondId)
  await fakeStripe.deliver(app, 'customer.subscription.deleted', secondId)
  await runBillingJob(billingJobTypes.usageSubscription)
  const thirdId = fakeStripe.usageSubscriptions[2]?.id ?? ''
  expect(new Set([usageSubscriptionId, secondId, thirdId]).size).toBe(3)
  expect(await usageSubscriptionOfAcme()).toBe(thirdId)
})

test('As an Admin, while the invoice of extra hours is past due each size stops at its included hours whatever the limit, a member is told to pay it rather than raise the limit, and paying it lifts that', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''
  expect(await setLimit({ kind: 'none' })).toMatchObject({ status: 200 })
  const hostId = await stoppedHost()
  await ranFor(hostId, 'small', '70 seconds', '0 seconds')

  fakeStripe.failPayment(usageSubscriptionId)
  await fakeStripe.deliver(app, 'invoice.payment_failed', usageSubscriptionId)
  expect(await runtimeHoursOfAcme()).toMatchObject({ isExtraPaused: true, limitAmount: 0, usedUpSizes: ['small'] })
  expect(await ensure()).toMatchObject({ failure: 'no_host', hostWake: 'unpaid_hours_used_up' })
  expect(
    await requestMutation(app, database, aliceInAcme, 'runtime.startCreatedHost', { workspaceId: acme, hostId }),
  ).toEqual(
    failedWith(
      "This workspace used this month's hours of this host size, and its extra hours are paused until the last invoice of extra hours is paid: an Admin can pay it from Workspace settings › Plan and billing",
    ),
  )

  fakeStripe.pay(usageSubscriptionId)
  await fakeStripe.deliver(app, 'invoice.paid', usageSubscriptionId)
  expect(await runtimeHoursOfAcme()).toMatchObject({ isExtraPaused: false, limitAmount: null, usedUpSizes: [] })
})

test('when the subscription of extra hours ends with its invoice unpaid, extra hours stay paused and no new one is created until that invoice is paid', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''
  expect(await setLimit({ kind: 'none' })).toMatchObject({ status: 200 })
  const hostId = await stoppedHost()
  await ranFor(hostId, 'small', '70 seconds', '0 seconds')
  fakeStripe.failPayment(usageSubscriptionId)
  await fakeStripe.deliver(app, 'invoice.payment_failed', usageSubscriptionId)

  fakeStripe.cancel(usageSubscriptionId)
  expect((await fakeStripe.deliver(app, 'customer.subscription.deleted', usageSubscriptionId)).body.outcome).toBe(
    'applied',
  )
  await runBillingJob(billingJobTypes.usageSubscription)
  expect(fakeStripe.usageSubscriptions).toHaveLength(1)
  expect(await usageSubscriptionOfAcme()).toBeNull()
  expect(await runtimeHoursOfAcme()).toMatchObject({ isExtraPaused: true, limitAmount: 0, usedUpSizes: ['small'] })
  expect(await ensure()).toMatchObject({ failure: 'no_host', hostWake: 'unpaid_hours_used_up' })

  fakeStripe.payLastInvoice(usageSubscriptionId)
  expect((await fakeStripe.deliver(app, 'invoice.paid', usageSubscriptionId)).body.outcome).toBe('applied')
  expect(await runtimeHoursOfAcme()).toMatchObject({ isExtraPaused: false, limitAmount: null, usedUpSizes: [] })
  await runBillingJob(billingJobTypes.usageSubscription)
  expect(fakeStripe.usageSubscriptions.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
    expect.any(String),
    expect.stringContaining(`-after-${usageSubscriptionId}`),
  ])
  expect(await usageSubscriptionOfAcme()).toBe(fakeStripe.usageSubscriptions[1]?.id)
})

const endTeamAndCloseItsExtraHours = async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  const subscriptionId = await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''
  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(app, 'customer.subscription.deleted', subscriptionId)
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.cancellations).toEqual([{ subscriptionId: usageSubscriptionId, refund: false, invoiceNow: true }])
  fakeStripe.openLastInvoice(usageSubscriptionId)
  return usageSubscriptionId
}

const expectExtraHoursPausedWithoutNewSubscription = async () => {
  await runBillingJob(billingJobTypes.usageSubscription)
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.usageSubscriptions).toHaveLength(1)
  expect(await usageSubscriptionOfAcme()).toBeNull()
  expect(await runtimeHoursOfAcme()).toMatchObject({ isExtraPaused: true, limitAmount: 0 })
}

const payFinalInvoiceAndExpectNewExtraHours = async (usageSubscriptionId: string) => {
  fakeStripe.payLastInvoice(usageSubscriptionId)
  expect((await fakeStripe.deliver(app, 'invoice.paid', usageSubscriptionId)).body.outcome).toBe('applied')
  expect(await runtimeHoursOfAcme()).toMatchObject({ isExtraPaused: false })
  await runBillingJob(billingJobTypes.usageSubscription)
  expect(fakeStripe.usageSubscriptions).toHaveLength(2)
  expect(await usageSubscriptionOfAcme()).toBe(fakeStripe.usageSubscriptions[1]?.id)
}

test('when the final invoice of extra hours fails after the Team plan ended, a return to Team starts with extra hours paused and no new subscription of them until that invoice is paid', async () => {
  const usageSubscriptionId = await endTeamAndCloseItsExtraHours()
  expect((await fakeStripe.deliver(app, 'customer.subscription.deleted', usageSubscriptionId)).body.outcome).toBe(
    'applied',
  )
  fakeStripe.failLastInvoice(usageSubscriptionId)
  expect((await fakeStripe.deliver(app, 'invoice.payment_failed', usageSubscriptionId)).body.outcome).toBe('applied')

  await returnToTeam()
  await expectExtraHoursPausedWithoutNewSubscription()

  await payFinalInvoiceAndExpectNewExtraHours(usageSubscriptionId)
})

test('a return to Team while the final invoice of extra hours is not yet charged pauses extra hours, with no new subscription of them, until that invoice is paid', async () => {
  const usageSubscriptionId = await endTeamAndCloseItsExtraHours()

  await returnToTeam()
  await expectExtraHoursPausedWithoutNewSubscription()

  await payFinalInvoiceAndExpectNewExtraHours(usageSubscriptionId)
})

test('when the final invoice of extra hours is paid but its event never arrives, the next run lifts the pause and creates the new subscription of extra hours', async () => {
  const usageSubscriptionId = await endTeamAndCloseItsExtraHours()
  await returnToTeam()
  await expectExtraHoursPausedWithoutNewSubscription()

  fakeStripe.payLastInvoice(usageSubscriptionId)
  await runBillingJob(billingJobTypes.sweep)
  expect(fakeStripe.usageSubscriptions).toHaveLength(2)
  expect(await usageSubscriptionOfAcme()).toBe(fakeStripe.usageSubscriptions[1]?.id)
  expect(await runtimeHoursOfAcme()).toMatchObject({ isExtraPaused: false })
})

test('when an Admin cancels the subscription of extra hours in Stripe and its final invoice is not yet charged, extra hours stay paused and no new one is created until that invoice is paid', async () => {
  fakeStripe.setRuntimeOffer(tinyOffer(0.003))
  await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.usageSubscription)
  const usageSubscriptionId = fakeStripe.usageSubscriptions[0]?.id ?? ''

  fakeStripe.cancel(usageSubscriptionId)
  fakeStripe.openLastInvoice(usageSubscriptionId)
  expect((await fakeStripe.deliver(app, 'customer.subscription.deleted', usageSubscriptionId)).body.outcome).toBe(
    'applied',
  )
  await expectExtraHoursPausedWithoutNewSubscription()

  await payFinalInvoiceAndExpectNewExtraHours(usageSubscriptionId)
})

test('a change of plan whose transaction started before another committed is recorded after it, so the history ends on the current plan', async () => {
  const started = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const earlier = transact(async (tx) => {
    await tx.dbTransaction.query('select now()', [])
    started.resolve()
    await proceed.promise
    await saveWorkspacePlan(tx, acme, { plan: 'team', includedRuntimeHours: null }, null)
  })
  await started.promise
  await transact((tx) => saveWorkspacePlan(tx, acme, { plan: 'enterprise', includedRuntimeHours: null }, null))
  proceed.resolve()
  await earlier

  const changes = await database.$client<{ plan: string }[]>`
    select plan from workspace_plan_changes where workspace_id = ${acme} order by changed_at`
  expect(changes.map(({ plan }) => plan)).toEqual(['starter', 'enterprise', 'team'])
})
