import { beforeEach, expect, test } from 'bun:test'
import type { ServerTransaction } from '@rocicorp/zero'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import {
  billingCheckoutPath,
  billingJobTypes,
  billingPath,
  billingPortalPath,
  billingRenewalSeatsPath,
  billingSeatNoticePath,
  billingSeatsPath,
  createBillingJobs,
} from '@spyria/billing/server'
import { transactWithin } from '@spyria/db/postgres'
import { purgeWorkspaceChunk, purgeWorkspaceRows } from '@spyria/db/server-writes'
import { schema } from '@spyria/db/zero'
import { externalGuestRoleId } from '@spyria/kernel'
import { createApp } from './app.ts'
import { enqueueSweeps, signInWithAccount } from './auth/sessions.ts'
import { startJobWorker } from './job-worker.ts'
import { createFakeBillingProvider } from './testing/fake-billing-provider.ts'
import {
  acme,
  alice,
  aliceInAcme,
  bob,
  failedWith,
  globex,
  llmGatewayAt,
  openSharedTestApp,
  requestMutation,
  sessionTokenOf,
  succeeded,
  testAuthSettings,
  waitFor,
} from './testing/testing.ts'
import { purgeWorkspaceNow } from './workspace-deletion.ts'

const { database, llmGateway } = await openSharedTestApp()
const fakeStripe = createFakeBillingProvider()
const hostCalls: string[] = []
const billingJobs = createBillingJobs({
  provider: fakeStripe.provider,
  hostsOf: () => ({
    stopCreated: async () => {
      hostCalls.push('stop')
    },
    removeCreated: async () => {
      hostCalls.push('remove')
    },
  }),
})
const transact = <Result>(work: (tx: ServerTransaction) => Promise<Result>) =>
  zeroDrizzle(schema, database).transaction(work)
const runBillingJob = (type: keyof typeof billingJobs) => billingJobs[type]({ workspaceId: acme, transact })

const appWith = (billing: 'off' | 'stripe') =>
  createApp({
    database,
    ...testAuthSettings,
    billing,
    billingProvider: fakeStripe.provider,
    billingEvents: fakeStripe.verifier,
    llmGateway: llmGatewayAt('http://127.0.0.1:9'),
  })
const billed = appWith('stripe')
const unbilled = appWith('off')
type App = typeof billed

beforeEach(async () => {
  await openSharedTestApp()
  fakeStripe.reset()
  hostCalls.splice(0)
  await database.$client`
    insert into workspace_plans (workspace_id, plan, changed_at) values (${acme}, 'starter', now())
    on conflict (workspace_id) do update set plan = excluded.plan`
})

const requestAs = async (userId: string, method: 'GET' | 'POST', path: string, body?: object, app: App = billed) => {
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

const dateOrNull = (value: Date | string | null) => (value === null ? null : new Date(value))

const planOfAcme = async () => {
  const [row] = await database.$client<
    {
      plan: string
      status: string | null
      subscriptionId: string | null
      seatsPaid: number
      seatsAtRenewal: number | null
      graceEndsAt: Date | string | null
      fellToStarterAt: Date | string | null
    }[]
  >`
      select plan, subscription_status as status, provider_subscription_id as "subscriptionId", seats_paid as "seatsPaid",
        seats_at_renewal as "seatsAtRenewal", grace_ends_at as "graceEndsAt", fell_to_starter_at as "fellToStarterAt"
      from workspace_plans where workspace_id = ${acme}`
  return row && { ...row, graceEndsAt: dateOrNull(row.graceEndsAt), fellToStarterAt: dateOrNull(row.fellToStarterAt) }
}

const startCheckout = async (offer = 'team-monthly') => {
  const { status, body } = await requestAs(alice, 'POST', billingCheckoutPath, { offer })
  expect(status).toBe(200)
  return String(body?.url)
}

const startTeam = async ({ isPaid = false } = {}) => {
  await startCheckout()
  const subscriptionId = fakeStripe.completeCheckout()
  if (isPaid) fakeStripe.pay(subscriptionId)
  expect((await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)).body.outcome).toBe('applied')
  return subscriptionId
}

const addMembers = async (names: readonly string[], role = 'member') => {
  for (const name of names)
    await database.$client`
      with added as (insert into users (id, email) values (${`user-${name}`}, ${`${name}@example.com`}) returning id)
      insert into memberships (workspace_id, user_id, role, display_name) select ${acme}, id, ${role}, ${name} from added`
}

const verifiedIdentity = (email: string) => ({
  confirmedEmail: email,
  issuer: 'https://accounts.example.com',
  subject: `subject-of-${email}`,
  canBindByEmail: true,
})

const inviteDirectly = (email: string, role = 'member') =>
  database.$client`
    insert into invitations (workspace_id, id, email, role, invited_by, created_at, expires_at)
    values (${acme}, ${crypto.randomUUID()}, ${email}, ${role}, ${alice}, now(), now() + interval '7 days')`

const rowsOf = async <Row>(rows: Promise<readonly Row[]>) => [...(await rows)]

const seatPurchasesOfAcme = () =>
  rowsOf(database.$client<{ memberId: string | null; seats: number; seatsAfter: number; sentAt: Date | null }[]>`
    select member_id as "memberId", seats, seats_after as "seatsAfter", sent_at as "sentAt"
    from seat_purchases where workspace_id = ${acme} order by purchased_at, seats_after`)

const trialClaimOfAlice = async () =>
  (
    await database.$client<
      { claimedAt: Date | null }[]
    >`select team_trial_claimed_at as "claimedAt" from users where id = ${alice}`
  )[0]?.claimedAt ?? null

const queuedJobsOf = async (type: string) =>
  (
    await database.$client<{ count: number }[]>`
      select count(*)::int as count from jobs where workspace_id = ${acme} and type = ${type} and state = 'queued'`
  )[0]?.count ?? 0

test('a billing event with a forged signature is refused and records nothing', async () => {
  await startCheckout()
  const subscriptionId = fakeStripe.completeCheckout()
  const forged = await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId, {
    secret: 'whsec_forged',
  })
  expect(forged.status).toBe(401)
  expect(forged.body.error).toBe('webhook_signature_not_valid')
  const stale = await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId, {
    at: new Date(Date.now() - 10 * 60_000),
  })
  expect(stale.status).toBe(401)
  expect(await database.$client`select 1 from billing_events where workspace_id = ${acme}`).toHaveLength(0)
  expect((await planOfAcme())?.plan).toBe('starter')
})

test('As an Admin, I start the Team trial: the workspace becomes Team when Stripe confirms the checkout, not when the browser returns', async () => {
  const url = await startCheckout()
  expect(url).toContain('/test/fake-stripe/checkout/')
  expect(fakeStripe.checkouts).toEqual([
    expect.objectContaining({
      workspaceId: acme,
      seats: 3,
      trialDays: 7,
      trialAddress: 'alice@example.com',
      returnUrl: `${testAuthSettings.appOrigin}/w/${acme}/settings/billing`,
    }),
  ])
  expect(fakeStripe.customers).toHaveLength(1)
  const subscriptionId = fakeStripe.completeCheckout()
  expect((await planOfAcme())?.plan).toBe('starter')
  await requestAs(alice, 'GET', billingPath)
  expect((await planOfAcme())?.plan).toBe('starter')
  expect((await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)).body.outcome).toBe('applied')
  expect(await planOfAcme()).toMatchObject({ plan: 'team', status: 'trialing', subscriptionId, seatsPaid: 3 })
  expect(await rowsOf(database.$client`select workspace_id as "workspaceId" from trial_claims`)).toEqual([
    { workspaceId: acme },
  ])
  expect(await trialClaimOfAlice()).not.toBeNull()
})

test('the provider customer is made once, and a checkout is refused while a live subscription exists', async () => {
  await startCheckout()
  await startCheckout('team-yearly')
  expect(fakeStripe.customers).toHaveLength(1)
  expect(new Set(fakeStripe.checkouts.map((checkout) => checkout.customerId)).size).toBe(1)
  const subscriptionId = fakeStripe.completeCheckout(fakeStripe.checkouts[0]?.id)
  await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)
  expect(await requestAs(alice, 'POST', billingCheckoutPath, { offer: 'team-monthly' })).toEqual({
    status: 409,
    body: {
      error: 'subscription_already_live',
      message: 'This workspace already has a Team subscription. Manage it from the billing portal.',
    },
  })
  expect((await requestAs(alice, 'POST', billingCheckoutPath, { offer: 'team-weekly' })).status).toBe(400)
})

test('a replayed event does nothing, even after the subscription changed', async () => {
  await startCheckout()
  const subscriptionId = fakeStripe.completeCheckout()
  const first = await fakeStripe.deliver(billed, 'customer.subscription.created', subscriptionId, {
    eventId: 'evt_once',
  })
  expect(first.body.outcome).toBe('applied')
  fakeStripe.failPayment(subscriptionId)
  const replay = await fakeStripe.deliver(billed, 'customer.subscription.created', subscriptionId, {
    eventId: 'evt_once',
  })
  expect(replay).toMatchObject({ status: 200, body: { outcome: 'duplicate' } })
  expect(await planOfAcme()).toMatchObject({ plan: 'team', status: 'trialing', graceEndsAt: null })
  expect(await rowsOf(database.$client`select type from billing_events where workspace_id = ${acme}`)).toEqual([
    { type: 'customer.subscription.created' },
  ])
})

test('an event arriving out of order leaves the current state, read back from Stripe', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  const late = await fakeStripe.signedEvent('customer.subscription.updated', subscriptionId)
  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(billed, 'customer.subscription.deleted', subscriptionId)
  expect((await planOfAcme())?.plan).toBe('starter')
  const response = await billed.request('/api/billing/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': late.signature },
    body: late.body,
  })
  expect(response.status).toBe(200)
  expect(await planOfAcme()).toMatchObject({ plan: 'starter', status: 'canceled' })
})

test('a second trial is refused, by workspace and by address', async () => {
  const subscriptionId = await startTeam()
  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(billed, 'customer.subscription.deleted', subscriptionId)
  await startCheckout()
  expect(fakeStripe.checkouts.at(-1)).toMatchObject({ trialDays: null, trialAddress: null })
  await database.$client`update users set team_trial_claimed_at = null where id = ${alice}`
  await startCheckout()
  expect(fakeStripe.checkouts.at(-1)).toMatchObject({ trialDays: null, trialAddress: null })
  await database.$client`delete from trial_claims where workspace_id = ${acme}`
  await database.$client`update users set team_trial_claimed_at = now() where id = ${alice}`
  await startCheckout()
  expect(fakeStripe.checkouts.at(-1)).toMatchObject({ trialDays: null, trialAddress: null })
  await database.$client`update users set team_trial_claimed_at = null where id = ${alice}`
  await startCheckout()
  expect(fakeStripe.checkouts.at(-1)).toMatchObject({ trialDays: 7, trialAddress: 'alice@example.com' })
})

test('a duplicate subscription is canceled and refunded, and the first one stays', async () => {
  await startCheckout()
  await startCheckout()
  const [first, second] = fakeStripe.checkouts
  const kept = fakeStripe.completeCheckout(first?.id)
  const duplicate = fakeStripe.completeCheckout(second?.id)
  await fakeStripe.deliver(billed, 'checkout.session.completed', kept)
  expect((await fakeStripe.deliver(billed, 'checkout.session.completed', duplicate)).body.outcome).toBe(
    'duplicate_canceled',
  )
  expect(fakeStripe.cancellations).toEqual([{ subscriptionId: duplicate, refund: true }])
  expect(await planOfAcme()).toMatchObject({ plan: 'team', subscriptionId: kept })
  expect((await fakeStripe.deliver(billed, 'customer.subscription.deleted', duplicate)).body.outcome).toBe('ignored')
  expect(await planOfAcme()).toMatchObject({ plan: 'team', subscriptionId: kept })
})

test('two people joining at once with one free seat buy exactly one seat', async () => {
  await startTeam({ isPaid: true })
  await database.$client`update workspace_plans set seats_paid = 4 where workspace_id = ${acme}`
  await inviteDirectly('dana@example.com')
  await inviteDirectly('eve@example.com')
  await Promise.all([
    signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe'),
    signInWithAccount(database, verifiedIdentity('eve@example.com'), 'stripe'),
  ])
  expect(await seatPurchasesOfAcme()).toEqual([{ memberId: expect.any(String), seats: 1, seatsAfter: 5, sentAt: null }])
  expect((await planOfAcme())?.seatsPaid).toBe(5)
  expect(await queuedJobsOf(billingJobTypes.sendSeats)).toBe(1)
})

test('a seat purchase is sent with its idempotency key and dated 00:00 UTC that day, and sent twice charges once', async () => {
  await startTeam({ isPaid: true })
  await inviteDirectly('dana@example.com')
  await signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe')
  await runBillingJob(billingJobTypes.sendSeats)
  const startOfToday = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000)
  expect(fakeStripe.seatCharges).toEqual([expect.objectContaining({ seats: 1, seatsAfter: 4, isDeclined: false })])
  const proratedFrom = fakeStripe.seatCharges[0]?.proratedFrom.getTime() ?? 0
  expect(proratedFrom).toBeGreaterThanOrEqual(Math.min(startOfToday.getTime(), Date.now()))
  expect(proratedFrom).toBeLessThanOrEqual(Date.now())
  expect((await seatPurchasesOfAcme())[0]?.sentAt).not.toBeNull()
  await database.$client`update seat_purchases set sent_at = null where workspace_id = ${acme}`
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges).toHaveLength(1)
})

test('a seat bought in the trial and not yet sent when the paid period starts stays paid, so the next join buys exactly one seat', async () => {
  const subscriptionId = await startTeam()
  await inviteDirectly('dana@example.com')
  await signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe')
  const seatsWithDana = (await planOfAcme())?.seatsPaid ?? 0
  const paidPeriodStart = new Date()
  const subscription = fakeStripe.subscriptions.get(subscriptionId)
  if (!subscription) throw new Error('The fake Stripe lost the subscription')
  Object.assign(subscription, {
    providerStatus: 'active',
    trialEndsAt: paidPeriodStart,
    currentPeriodStart: paidPeriodStart,
    currentPeriodEnd: new Date(paidPeriodStart.getTime() + 30 * 86_400_000),
  })
  expect((await fakeStripe.deliver(billed, 'customer.subscription.updated', subscriptionId)).body.outcome).toBe(
    'applied',
  )
  expect((await planOfAcme())?.seatsPaid).toBe(seatsWithDana)
  await inviteDirectly('eve@example.com')
  await signInWithAccount(database, verifiedIdentity('eve@example.com'), 'stripe')
  expect((await seatPurchasesOfAcme()).map(({ seats, seatsAfter }) => ({ seats, seatsAfter }))).toEqual([
    { seats: 1, seatsAfter: seatsWithDana },
    { seats: 1, seatsAfter: seatsWithDana + 1 },
  ])
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges.map(({ seats, seatsAfter }) => ({ seats, seatsAfter }))).toEqual([
    { seats: 1, seatsAfter: seatsWithDana },
    { seats: 1, seatsAfter: seatsWithDana + 1 },
  ])
  expect(fakeStripe.subscriptions.get(subscriptionId)?.seats).toBe(seatsWithDana + 1)
})

test('a failed seat charge still admits the member, and the failed payment starts the 72-hour grace', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  fakeStripe.declineCharges(true)
  await inviteDirectly('dana@example.com')
  await signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe')
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges).toEqual([expect.objectContaining({ isDeclined: true })])
  const before = Date.now()
  await fakeStripe.deliver(billed, 'invoice.payment_failed', subscriptionId)
  const plan = await planOfAcme()
  expect(plan?.status).toBe('past_due')
  const graceEndsAt = plan?.graceEndsAt?.getTime() ?? 0
  expect(graceEndsAt).toBeGreaterThanOrEqual(before + 72 * 3_600_000 - 1000)
  expect(graceEndsAt).toBeLessThanOrEqual(Date.now() + 72 * 3_600_000 + 1000)
  expect(await queuedJobsOf(billingJobTypes.graceDeadline)).toBe(1)
  expect(
    await database.$client`
      select 1 from memberships m join users u on u.id = m.user_id
      where m.workspace_id = ${acme} and u.email = 'dana@example.com' and m.removed_at is null`,
  ).toHaveLength(1)
})

test('the grace deadline cancels the subscription and falls to Starter: guests are refused and created hosts stop', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  await addMembers(['gwen'], externalGuestRoleId)
  fakeStripe.failPayment(subscriptionId)
  await fakeStripe.deliver(billed, 'invoice.payment_failed', subscriptionId)
  expect(await runBillingJob(billingJobTypes.graceDeadline)).toBeUndefined()
  expect(fakeStripe.cancellations).toEqual([])
  await database.$client`update workspace_plans set grace_ends_at = now() - interval '1 second' where workspace_id = ${acme}`
  await runBillingJob(billingJobTypes.graceDeadline)
  expect(fakeStripe.cancellations).toEqual([{ subscriptionId, refund: false }])
  expect(await planOfAcme()).toMatchObject({ plan: 'starter', status: 'canceled', seatsPaid: 0, graceEndsAt: null })
  expect((await planOfAcme())?.fellToStarterAt).not.toBeNull()
  expect(
    await database.$client`
      select 1 from memberships where workspace_id = ${acme} and user_id = 'user-gwen' and access_expires_at <= now()`,
  ).toHaveLength(1)
  expect(
    await rowsOf(database.$client`
      select actor_id from workspace_events
      where workspace_id = ${acme} and type = 'member.access_changed' and payload->>'memberId' = 'user-gwen'`),
  ).toEqual([{ actor_id: 'billing' }])
  await runBillingJob(billingJobTypes.stopHosts)
  expect(hostCalls).toEqual(['stop'])
  await runBillingJob(billingJobTypes.removeKeptHosts)
  expect(hostCalls).toEqual(['stop'])
  await database.$client`
    update workspace_plans set fell_to_starter_at = now() - interval '30 days' where workspace_id = ${acme}`
  await runBillingJob(billingJobTypes.removeKeptHosts)
  expect(hostCalls).toEqual(['stop', 'remove'])
})

test('a payment before the grace deadline clears it and keeps Team', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  fakeStripe.failPayment(subscriptionId)
  await fakeStripe.deliver(billed, 'invoice.payment_failed', subscriptionId)
  expect((await planOfAcme())?.graceEndsAt).not.toBeNull()
  fakeStripe.pay(subscriptionId)
  await fakeStripe.deliver(billed, 'invoice.paid', subscriptionId)
  expect(await planOfAcme()).toMatchObject({ plan: 'team', status: 'active', graceEndsAt: null })
  await runBillingJob(billingJobTypes.graceDeadline)
  expect(fakeStripe.cancellations).toEqual([])
  expect((await planOfAcme())?.plan).toBe('team')
})

test('a cancellation falls to Starter with the members over the limit kept and nothing more added', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  await addMembers(['dana', 'eve', 'finn'])
  expect(
    await requestMutation(billed, database, aliceInAcme, 'workspace.createWorkspaceRole', {
      workspaceId: acme,
      id: 'reviewers',
      name: 'Reviewers',
      permissions: ['costs.view'],
    }),
  ).toEqual(succeeded)
  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(billed, 'customer.subscription.deleted', subscriptionId)
  expect((await planOfAcme())?.plan).toBe('starter')
  expect(
    await database.$client`select 1 from memberships where workspace_id = ${acme} and removed_at is null`,
  ).toHaveLength(6)
  expect(
    await database.$client`select 1 from workspace_roles where workspace_id = ${acme} and id = 'reviewers'`,
  ).toHaveLength(1)
  expect(
    await requestMutation(billed, database, aliceInAcme, 'workspace.inviteMember', {
      workspaceId: acme,
      id: crypto.randomUUID(),
      email: 'gus@example.com',
      role: 'member',
    }),
  ).toEqual(
    failedWith(
      'This workspace has the 5 members of the free plan, pending invites included. An Admin can upgrade to Team to invite more.',
    ),
  )
  expect(
    await requestMutation(billed, database, aliceInAcme, 'workspace.createWorkspaceRole', {
      workspaceId: acme,
      id: 'auditors',
      name: 'Auditors',
      permissions: ['audit.view'],
    }),
  ).toEqual(
    failedWith('The free plan has the built-in roles only. An Admin can upgrade to Team to create custom roles.'),
  )
})

test('As an Admin, I buy seats in advance, which are kept at renewal, and choose how many free seats to keep', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  expect((await requestAs(alice, 'POST', billingSeatsPath, { seats: 2 })).status).toBe(200)
  expect(await seatPurchasesOfAcme()).toEqual([{ memberId: null, seats: 2, seatsAfter: 5, sentAt: null }])
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges).toEqual([expect.objectContaining({ subscriptionId, seats: 2, seatsAfter: 5 })])
  expect(fakeStripe.renewals.at(-1)).toEqual({ subscriptionId, seats: 5 })
  expect((await planOfAcme())?.seatsAtRenewal).toBe(5)
  expect((await requestAs(alice, 'POST', billingRenewalSeatsPath, { seats: 4 })).status).toBe(200)
  expect((await planOfAcme())?.seatsAtRenewal).toBe(4)
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.renewals.at(-1)).toEqual({ subscriptionId, seats: 4 })
  expect(await requestAs(alice, 'POST', billingRenewalSeatsPath, { seats: 2 })).toEqual({
    status: 400,
    body: {
      error: 'seat_count_not_valid',
      message: 'Keep from 3 seats, the ones in use, to 5, the seats paid for this period',
    },
  })
  expect((await requestAs(alice, 'POST', billingSeatsPath, { seats: 0 })).status).toBe(400)
})

test('As an Admin, I add seats: in one step, free seats set to end at renewal are kept first and only the rest are bought', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  expect((await requestAs(alice, 'POST', billingSeatsPath, { seats: 2 })).status).toBe(200)
  expect((await requestAs(alice, 'POST', billingRenewalSeatsPath, { seats: 3 })).status).toBe(200)
  await runBillingJob(billingJobTypes.sendSeats)
  const { status, body } = await requestAs(alice, 'POST', billingSeatsPath, { seats: 3 })
  expect(status).toBe(200)
  expect(body).toMatchObject({ plan: { seatsPaid: 6, seatsAtRenewal: 6 } })
  expect(await seatPurchasesOfAcme()).toEqual([
    { memberId: null, seats: 2, seatsAfter: 5, sentAt: expect.anything() },
    { memberId: null, seats: 1, seatsAfter: 6, sentAt: null },
  ])
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges.at(-1)).toEqual(expect.objectContaining({ subscriptionId, seats: 1, seatsAfter: 6 }))
  expect(fakeStripe.renewals.at(-1)).toEqual({ subscriptionId, seats: 6 })
})

test('As an Admin, adding only seats set to end at renewal buys nothing', async () => {
  await startTeam({ isPaid: true })
  expect((await requestAs(alice, 'POST', billingSeatsPath, { seats: 2 })).status).toBe(200)
  expect((await requestAs(alice, 'POST', billingRenewalSeatsPath, { seats: 3 })).status).toBe(200)
  expect((await requestAs(alice, 'POST', billingSeatsPath, { seats: 1 })).status).toBe(200)
  expect(await planOfAcme()).toMatchObject({ seatsPaid: 5, seatsAtRenewal: 4 })
  expect(await seatPurchasesOfAcme()).toHaveLength(1)
})

test('the inviter is told when an invite adds a paid seat', async () => {
  await startTeam({ isPaid: true })
  expect((await requestAs(alice, 'GET', billingSeatNoticePath)).body).toEqual({ addsPaidSeat: true })
  await database.$client`update workspace_plans set seats_paid = 5 where workspace_id = ${acme}`
  expect((await requestAs(alice, 'GET', billingSeatNoticePath)).body).toEqual({ addsPaidSeat: false })
  await inviteDirectly('dana@example.com')
  await inviteDirectly('eve@example.com')
  expect((await requestAs(alice, 'GET', billingSeatNoticePath)).body).toEqual({ addsPaidSeat: true })
  expect((await requestAs(alice, 'GET', billingSeatNoticePath, undefined, unbilled)).body).toEqual({
    addsPaidSeat: false,
  })
})

test('the plan and billing are read and changed only with billing.manage', async () => {
  await startTeam({ isPaid: true })
  const refusal = {
    status: 403,
    body: {
      error: 'missing_workspace_permission',
      message: 'Your workspace role does not allow this: Manage the plan and billing',
    },
  }
  expect(await requestAs(bob, 'GET', billingPath)).toEqual(refusal)
  expect(await requestAs(bob, 'POST', billingCheckoutPath, { offer: 'team-monthly' })).toEqual(refusal)
  expect(await requestAs(bob, 'POST', billingPortalPath)).toEqual(refusal)
  expect(await requestAs(bob, 'POST', billingSeatsPath, { seats: 1 })).toEqual(refusal)
  expect(await requestAs(bob, 'POST', billingRenewalSeatsPath, { seats: 3 })).toEqual(refusal)
  expect(fakeStripe.seatCharges).toEqual([])
  const { status, body } = await requestAs(alice, 'GET', billingPath)
  expect(status).toBe(200)
  expect(body).toMatchObject({
    billing: 'stripe',
    plan: { plan: 'team', status: 'active', seatsInUse: 3, seatsPaid: 3 },
  })
  expect((await requestAs(alice, 'POST', billingPortalPath)).body?.url).toContain('/test/fake-stripe/portal')
})

test('with billing off, the webhook route acknowledges an event and changes nothing', async () => {
  await startCheckout()
  const subscriptionId = fakeStripe.completeCheckout()
  expect((await fakeStripe.deliver(unbilled, 'checkout.session.completed', subscriptionId)).body.outcome).toBe(
    'ignored',
  )
  expect((await planOfAcme())?.plan).toBe('starter')
  expect((await requestAs(alice, 'GET', billingPath, undefined, unbilled)).body).toEqual({ billing: 'off', plan: null })
})

test('an event applies the subscription read back under the lock on the plan, not one read before it', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  const canceledAfterFirstRead = createApp({
    database,
    ...testAuthSettings,
    billing: 'stripe',
    billingProvider: {
      ...fakeStripe.provider,
      subscriptionOf: async (id) => {
        const read = await fakeStripe.provider.subscriptionOf(id)
        fakeStripe.cancel(id)
        return read
      },
    },
    billingEvents: fakeStripe.verifier,
    llmGateway: llmGatewayAt('http://127.0.0.1:9'),
  })
  await fakeStripe.deliver(canceledAfterFirstRead, 'customer.subscription.updated', subscriptionId)
  expect(await planOfAcme()).toMatchObject({ plan: 'starter', status: 'canceled' })
})

test('a seat purchase left unsent by a canceled subscription is never sent to the next one', async () => {
  const canceled = await startTeam({ isPaid: true })
  await inviteDirectly('dana@example.com')
  await signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe')
  fakeStripe.cancel(canceled)
  await fakeStripe.deliver(billed, 'customer.subscription.deleted', canceled)
  const next = await startTeam({ isPaid: true })
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges).toEqual([])
  expect(fakeStripe.renewals).toEqual([expect.objectContaining({ subscriptionId: next })])
  expect(await seatPurchasesOfAcme()).toEqual([{ memberId: expect.any(String), seats: 1, seatsAfter: 4, sentAt: null }])
})

test('the billing sweep is scheduled for every workspace with the other recurring sweeps', async () => {
  await database.$client`delete from jobs where workspace_id = ${acme} and type = ${billingJobTypes.sweep}`
  await enqueueSweeps(database, acme)
  expect(await queuedJobsOf(billingJobTypes.sweep)).toBe(1)
})

const eraseAcme = async () => {
  await database.$client`update workspaces set deleted_at = now(), purge_at = now() where workspace_id = ${acme}`
  await database.$client.begin((sql) =>
    transactWithin(sql)(async (tx) => {
      let deleted = await purgeWorkspaceChunk(tx, acme, 1000)
      while (deleted > 0) deleted = await purgeWorkspaceChunk(tx, acme, 1000)
      await purgeWorkspaceRows(tx, acme)
    }),
  )
}

const queuedRunAtOf = async (type: string) =>
  (
    await database.$client<{ runAt: Date | string }[]>`
      select run_at as "runAt" from jobs where workspace_id = ${acme} and type = ${type} and state = 'queued'`
  ).map(({ runAt }) => new Date(runAt).getTime())

test('the grace deadline job is due no earlier than the deadline, and run early it waits for the deadline instead of ending', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  fakeStripe.failPayment(subscriptionId)
  await fakeStripe.deliver(billed, 'invoice.payment_failed', subscriptionId)
  const graceEndsAt = (await planOfAcme())?.graceEndsAt?.getTime() ?? 0
  const [scheduledAt] = await queuedRunAtOf(billingJobTypes.graceDeadline)
  expect(scheduledAt).toBeGreaterThanOrEqual(graceEndsAt)
  await database.$client`delete from jobs where workspace_id = ${acme} and type = ${billingJobTypes.graceDeadline}`
  await runBillingJob(billingJobTypes.graceDeadline)
  expect(fakeStripe.cancellations).toEqual([])
  expect((await planOfAcme())?.plan).toBe('team')
  expect(await queuedRunAtOf(billingJobTypes.graceDeadline)).toEqual([expect.any(Number)])
  expect((await queuedRunAtOf(billingJobTypes.graceDeadline))[0]).toBeGreaterThanOrEqual(graceEndsAt)
})

test('the removal of kept hosts is due no earlier than 30 days after the fall, and run early it waits instead of ending', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(billed, 'customer.subscription.deleted', subscriptionId)
  const removalAt = ((await planOfAcme())?.fellToStarterAt?.getTime() ?? 0) + 30 * 86_400_000
  expect((await queuedRunAtOf(billingJobTypes.removeKeptHosts))[0]).toBeGreaterThanOrEqual(removalAt)
  await database.$client`delete from jobs where workspace_id = ${acme} and type = ${billingJobTypes.removeKeptHosts}`
  await runBillingJob(billingJobTypes.removeKeptHosts)
  expect(hostCalls).not.toContain('remove')
  expect((await queuedRunAtOf(billingJobTypes.removeKeptHosts))[0]).toBeGreaterThanOrEqual(removalAt)
})

test('a seat purchase Stripe refuses leaves the purchases sent before it marked as sent', async () => {
  await startTeam({ isPaid: true })
  await inviteDirectly('dana@example.com')
  await signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe')
  await inviteDirectly('eve@example.com')
  await signInWithAccount(database, verifiedIdentity('eve@example.com'), 'stripe')
  let sends = 0
  const refusingSecond = createBillingJobs({
    provider: {
      ...fakeStripe.provider,
      purchaseSeats: async (request) => {
        sends += 1
        if (sends === 2) throw new Error('Stripe refused the seat purchase')
        await fakeStripe.provider.purchaseSeats(request)
      },
    },
    hostsOf: () => ({ stopCreated: async () => undefined, removeCreated: async () => undefined }),
  })
  await expect(refusingSecond[billingJobTypes.sendSeats]({ workspaceId: acme, transact })).rejects.toBeInstanceOf(Error)
  const purchases = await seatPurchasesOfAcme()
  expect(purchases.map(({ sentAt }) => sentAt !== null)).toEqual([true, false])
  expect(fakeStripe.seatCharges).toHaveLength(1)
})

test('an Admin whose only workspace is erased keeps their account and its trial claim, so another workspace gets no trial for that address', async () => {
  await addMembers(['nora'], 'admin')
  await addMembers(['otto'])
  const checkoutAsNora = async (workspace: string) => {
    const response = await billed.request(billingCheckoutPath, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await sessionTokenOf(database, workspace, 'user-nora')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ offer: 'team-monthly' }),
    })
    expect(response.status).toBe(200)
    return fakeStripe.checkouts.at(-1)
  }
  expect(await checkoutAsNora(acme)).toMatchObject({ trialDays: 7, trialAddress: 'nora@example.com' })
  const subscriptionId = fakeStripe.completeCheckout()
  await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)
  fakeStripe.cancel(subscriptionId)
  await fakeStripe.deliver(billed, 'customer.subscription.deleted', subscriptionId)
  expect(
    await database.$client`select 1 from account_identities where user_id in ('user-nora', 'user-otto')`,
  ).toHaveLength(0)

  await eraseAcme()

  expect(
    await rowsOf(
      database.$client<{ id: string; isClaimed: boolean }[]>`
        select id, team_trial_claimed_at is not null as "isClaimed" from users
        where id in ('user-nora', 'user-otto') order by id`,
    ),
  ).toEqual([{ id: 'user-nora', isClaimed: true }])
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name) values (${globex}, 'user-nora', 'admin', 'nora')`
  await database.$client`
    insert into workspace_plans (workspace_id, plan, changed_at) values (${globex}, 'starter', now())
    on conflict (workspace_id) do update set plan = excluded.plan`
  expect(await checkoutAsNora(globex)).toMatchObject({ workspaceId: globex, trialDays: null, trialAddress: null })
})

const renewalSeatsOfAcme = (subscriptionId: string) =>
  fakeStripe.renewals.filter((renewal) => renewal.subscriptionId === subscriptionId).at(-1)?.seats

const aliceInGlobex = { workspaceId: globex, userId: alice }

const checkoutInGlobex = async () => {
  await database.$client`
    insert into workspace_plans (workspace_id, plan, changed_at) values (${globex}, 'starter', now())
    on conflict (workspace_id) do update set plan = excluded.plan`
  const response = await billed.request(billingCheckoutPath, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${await sessionTokenOf(database, globex, alice)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ offer: 'team-monthly' }),
  })
  expect(response.status).toBe(200)
}

const subscriptionOfGlobex = async () =>
  (
    await database.$client<{ plan: string; subscriptionId: string | null }[]>`
      select plan, provider_subscription_id as "subscriptionId" from workspace_plans where workspace_id = ${globex}`
  )[0]

const deleteGlobex = async () =>
  expect(
    await requestMutation(billed, database, aliceInGlobex, 'workspace.deleteWorkspace', {
      workspaceId: globex,
      confirmation: 'DELETE',
    }),
  ).toEqual(succeeded)

const eraseGlobexWithItsCleanup = async () => {
  const worker = startJobWorker(database, {
    pollIntervalMilliseconds: 5,
    cleanupPollMilliseconds: 20,
    llmGateway,
    billingProvider: fakeStripe.provider,
  })
  try {
    await purgeWorkspaceNow(database, globex)
    await waitFor(
      async () => (await database.$client`select 1 from workspaces where workspace_id = ${globex}`).length === 0,
    )
  } finally {
    await worker.stop()
  }
}

test('deleting a Team workspace keeps its subscription through the grace period, then cancels it without refund before the workspace is erased', async () => {
  await checkoutInGlobex()
  const subscriptionId = fakeStripe.completeCheckout()
  fakeStripe.pay(subscriptionId)
  expect((await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)).body.outcome).toBe('applied')
  await deleteGlobex()
  expect(fakeStripe.cancellations).toEqual([])
  await eraseGlobexWithItsCleanup()
  expect(fakeStripe.cancellations).toEqual([{ subscriptionId, refund: false }])
})

test('someone joining into a free paid seat buys nothing and sets the seats Stripe renews to the seats in use', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  await database.$client`update workspace_plans set seats_paid = 4 where workspace_id = ${acme}`
  await inviteDirectly('dana@example.com')
  await signInWithAccount(database, verifiedIdentity('dana@example.com'), 'stripe')
  expect(await seatPurchasesOfAcme()).toEqual([])
  expect(await queuedJobsOf(billingJobTypes.sendSeats)).toBe(1)
  await runBillingJob(billingJobTypes.sendSeats)
  expect(renewalSeatsOfAcme(subscriptionId)).toBe(4)
})

test('removing a member sets the seats Stripe renews to the seats left in use, and the paid seat stays paid until the period ends', async () => {
  const subscriptionId = await startTeam({ isPaid: true })
  await database.$client`delete from jobs where workspace_id = ${acme} and type = ${billingJobTypes.sendSeats}`
  expect(
    await requestMutation(billed, database, aliceInAcme, 'workspace.removeMember', {
      workspaceId: acme,
      memberId: bob,
    }),
  ).toEqual(succeeded)
  expect(await queuedJobsOf(billingJobTypes.sendSeats)).toBe(1)
  await runBillingJob(billingJobTypes.sendSeats)
  expect(renewalSeatsOfAcme(subscriptionId)).toBe(2)
  expect((await planOfAcme())?.seatsPaid).toBe(3)
})

const endAccessOfGwen = () =>
  database.$client`
    update memberships set access_expires_at = now() - interval '1 second'
    where workspace_id = ${acme} and user_id = 'user-gwen'`
const restoreGwen = () =>
  requestMutation(billed, database, aliceInAcme, 'workspace.changeGuestAccess', {
    workspaceId: acme,
    memberId: 'user-gwen',
    accessDays: 30,
  })

test('restoring the access of an external guest on Team takes a seat, and buys one when none is free', async () => {
  await startTeam({ isPaid: true })
  await addMembers(['gwen'], externalGuestRoleId)
  await endAccessOfGwen()
  expect(await restoreGwen()).toEqual(succeeded)
  expect(await seatPurchasesOfAcme()).toEqual([{ memberId: 'user-gwen', seats: 1, seatsAfter: 4, sentAt: null }])
  expect((await planOfAcme())?.seatsPaid).toBe(4)
})

test('restoring the access of an external guest on the free plan is refused with the plan named, and the access stays ended', async () => {
  await addMembers(['gwen'], externalGuestRoleId)
  await endAccessOfGwen()
  expect(await restoreGwen()).toEqual(
    failedWith('The free plan has no external guests. An Admin can upgrade to Team to invite them.'),
  )
  expect(
    await database.$client`
      select 1 from memberships where workspace_id = ${acme} and user_id = 'user-gwen' and access_expires_at < now()`,
  ).toHaveLength(1)
  expect(await seatPurchasesOfAcme()).toEqual([])
})

test('members who join while a paid checkout is open buy their seats when the subscription arrives', async () => {
  await database.$client`update users set team_trial_claimed_at = now() where id = ${alice}`
  await startCheckout()
  expect(fakeStripe.checkouts.at(-1)).toMatchObject({ seats: 3, trialDays: null })
  await addMembers(['dana', 'eve'])
  const subscriptionId = fakeStripe.completeCheckout()
  expect((await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)).body.outcome).toBe('applied')
  expect(await seatPurchasesOfAcme()).toEqual([{ memberId: null, seats: 2, seatsAfter: 5, sentAt: null }])
  expect((await planOfAcme())?.seatsPaid).toBe(5)
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges).toEqual([expect.objectContaining({ subscriptionId, seats: 2, seatsAfter: 5 })])
})

test('members who join while a trial checkout is open buy nothing, and the seats Stripe charges at the end of the trial follow them', async () => {
  await startCheckout()
  await addMembers(['dana', 'eve'])
  const subscriptionId = fakeStripe.completeCheckout()
  await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)
  expect(await seatPurchasesOfAcme()).toEqual([])
  await runBillingJob(billingJobTypes.sendSeats)
  expect(fakeStripe.seatCharges).toEqual([])
  expect(renewalSeatsOfAcme(subscriptionId)).toBe(5)
})

test('a checkout completed while the workspace waits to be deleted is recorded, so the erasure cancels it', async () => {
  await checkoutInGlobex()
  await deleteGlobex()
  const subscriptionId = fakeStripe.completeCheckout()
  expect((await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)).body.outcome).toBe('applied')
  expect(await subscriptionOfGlobex()).toEqual({ plan: 'team', subscriptionId })
  expect(fakeStripe.cancellations).toEqual([])
  await eraseGlobexWithItsCleanup()
  expect(fakeStripe.cancellations).toEqual([{ subscriptionId, refund: false }])
})

test('a subscription arriving once the erasure of its workspace has begun is canceled without refund', async () => {
  await startCheckout()
  await database.$client`update workspaces set deleted_at = now(), purge_at = now() where workspace_id = ${acme}`
  const subscriptionId = fakeStripe.completeCheckout()
  await fakeStripe.deliver(billed, 'checkout.session.completed', subscriptionId)
  expect(await queuedJobsOf(billingJobTypes.cancelForDeletion)).toBe(1)
  await runBillingJob(billingJobTypes.cancelForDeletion)
  expect(fakeStripe.cancellations).toEqual([{ subscriptionId, refund: false }])
})
