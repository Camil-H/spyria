import { expect, test } from 'bun:test'
import { type PlanBilling, projectionOf, usageSubscriptionKeyOf, withUsageSubscriptionEnded } from './plan-billing.ts'
import type { ProviderSubscription } from './subscription.ts'

const now = new Date('2026-12-21T10:00:00Z')
const periodStart = new Date('2026-12-21T09:00:00Z')
const periodEnd = new Date('2026-12-28T09:00:00Z')

const starter: PlanBilling = {
  plan: 'starter',
  status: null,
  interval: null,
  subscriptionId: null,
  trialEndsAt: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  seatsPaid: 0,
  seatsAtRenewal: null,
  graceEndsAt: null,
  fellToStarterAt: null,
  runtimeOffer: null,
  runtimeLimit: { kind: 'default' },
  usageSubscriptionId: null,
  isUsageSubscriptionPastDue: false,
  endedUsageSubscriptionId: null,
}

const subscription = (overrides: Partial<ProviderSubscription> = {}): ProviderSubscription => ({
  id: 'sub_1',
  customerId: 'cus_1',
  workspaceId: 'workspace-acme',
  trialAddress: 'alice@acme.test',
  isUsageOnly: false,
  providerStatus: 'trialing',
  interval: 'month',
  seats: 3,
  trialEndsAt: periodEnd,
  currentPeriodStart: periodStart,
  currentPeriodEnd: periodEnd,
  latestInvoice: null,
  ...overrides,
})

const projectedPlanOf = (current: PlanBilling, from: ProviderSubscription, at = now, unsent = 0) => {
  const projection = projectionOf(current, from, at, unsent)
  if (projection.kind !== 'projected') throw new Error(`expected a projection, got ${projection.kind}`)
  return projection
}

test('a trialing subscription puts a Starter workspace on Team in trial, with the seats of the subscription', () => {
  expect(projectedPlanOf(starter, subscription())).toEqual({
    kind: 'projected',
    fellToStarter: false,
    graceStarted: false,
    plan: {
      plan: 'team',
      status: 'trialing',
      interval: 'month',
      subscriptionId: 'sub_1',
      trialEndsAt: periodEnd,
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      seatsPaid: 3,
      seatsAtRenewal: null,
      graceEndsAt: null,
      fellToStarterAt: null,
      runtimeOffer: null,
      runtimeLimit: { kind: 'default' },
      usageSubscriptionId: null,
      isUsageSubscriptionPastDue: false,
      endedUsageSubscriptionId: null,
    },
  })
})

test('the provider statuses map to the four plan statuses', () => {
  const statusOf = (providerStatus: string) => projectedPlanOf(starter, subscription({ providerStatus })).plan.status
  expect(statusOf('active')).toBe('active')
  expect(statusOf('past_due')).toBe('past_due')
  expect(statusOf('unpaid')).toBe('past_due')
  const team = projectedPlanOf(starter, subscription()).plan
  for (const providerStatus of ['canceled', 'incomplete_expired', 'paused'])
    expect(projectedPlanOf(team, subscription({ providerStatus })).plan).toMatchObject({
      plan: 'starter',
      status: 'canceled',
    })
})

test('within a period the seats paid keep the seats bought in the app, and a new period takes the seats renewed', () => {
  const team = { ...projectedPlanOf(starter, subscription()).plan, seatsPaid: 5, seatsAtRenewal: 4 }
  expect(projectedPlanOf(team, subscription({ seats: 4 })).plan).toMatchObject({ seatsPaid: 5, seatsAtRenewal: 4 })
  const renewed = subscription({ seats: 4, providerStatus: 'active', currentPeriodStart: periodEnd })
  expect(projectedPlanOf(team, renewed).plan).toMatchObject({ seatsPaid: 4, seatsAtRenewal: null, trialEndsAt: null })
})

test('a new period keeps the seats of a purchase not yet sent to Stripe, so the next join does not buy that seat again', () => {
  const team = { ...projectedPlanOf(starter, subscription({ seats: 2 })).plan, seatsPaid: 3 }
  const renewed = subscription({ seats: 2, providerStatus: 'active', currentPeriodStart: periodEnd })
  expect(projectedPlanOf(team, renewed, now, 3).plan.seatsPaid).toBe(3)
  expect(projectedPlanOf(team, renewed, now, 1).plan.seatsPaid).toBe(2)
})

test('a failed payment starts a 72-hour grace once, and a payment clears it', () => {
  const team = projectedPlanOf(starter, subscription({ providerStatus: 'active' })).plan
  const failing = projectedPlanOf(team, subscription({ providerStatus: 'past_due' }))
  expect(failing.graceStarted).toBe(true)
  expect(failing.plan.graceEndsAt).toEqual(new Date('2026-12-24T10:00:00Z'))
  const later = projectedPlanOf(
    failing.plan,
    subscription({ providerStatus: 'past_due' }),
    new Date('2026-12-22T10:00:00Z'),
  )
  expect(later.graceStarted).toBe(false)
  expect(later.plan.graceEndsAt).toEqual(new Date('2026-12-24T10:00:00Z'))
  expect(projectedPlanOf(later.plan, subscription({ providerStatus: 'active' })).plan.graceEndsAt).toBeNull()
})

test('a canceled subscription falls to Starter once, with no seats and no grace', () => {
  const team = projectedPlanOf(starter, subscription({ providerStatus: 'past_due' })).plan
  const fallen = projectedPlanOf(team, subscription({ providerStatus: 'canceled' }))
  expect(fallen.fellToStarter).toBe(true)
  expect(fallen.plan).toMatchObject({ plan: 'starter', seatsPaid: 0, graceEndsAt: null, fellToStarterAt: now })
  const again = projectedPlanOf(
    fallen.plan,
    subscription({ providerStatus: 'canceled' }),
    new Date('2026-12-23T00:00:00Z'),
  )
  expect(again.fellToStarter).toBe(false)
  expect(again.plan.fellToStarterAt).toEqual(now)
})

test('a subscription whose first payment has not succeeded changes nothing: no Team, no grace, and no duplicate to refund', () => {
  const incomplete = subscription({ providerStatus: 'incomplete', trialEndsAt: null })
  expect(projectionOf(starter, incomplete, now, 0)).toEqual({ kind: 'ignored' })
  const team = projectedPlanOf(starter, subscription()).plan
  expect(projectionOf(team, { ...incomplete, id: 'sub_2' }, now, 0)).toEqual({ kind: 'ignored' })
})

test('a second live subscription is a duplicate, and an old canceled one changes nothing', () => {
  const team = projectedPlanOf(starter, subscription()).plan
  expect(projectionOf(team, subscription({ id: 'sub_2' }), now, 0)).toEqual({ kind: 'duplicate' })
  expect(projectionOf(team, subscription({ id: 'sub_2', providerStatus: 'canceled' }), now, 0)).toEqual({
    kind: 'ignored',
  })
  expect(projectionOf(starter, subscription({ id: 'sub_0', providerStatus: 'canceled' }), now, 0)).toEqual({
    kind: 'ignored',
  })
})

test('a new subscription after a canceled one puts the workspace back on Team', () => {
  const fallen = { ...starter, status: 'canceled' as const, subscriptionId: 'sub_1', fellToStarterAt: now }
  expect(projectedPlanOf(fallen, subscription({ id: 'sub_2', providerStatus: 'active' })).plan).toMatchObject({
    plan: 'team',
    subscriptionId: 'sub_2',
    fellToStarterAt: null,
  })
})

test('an Enterprise workspace is set by the operator and never projected from a subscription', () => {
  expect(projectionOf({ ...starter, plan: 'enterprise' }, subscription(), now, 0)).toEqual({ kind: 'ignored' })
})

test('a projection keeps the runtime offer, the limit an Admin set and the usage subscription, also once it falls to Starter', () => {
  const runtimeOffer = {
    includedHours: { small: 40, medium: 10, large: 2 },
    trialDays: 7,
    pricePerHour: { small: 5, medium: 20, large: 80 },
    currency: 'usd',
  }
  const team = {
    ...projectedPlanOf(starter, subscription({ providerStatus: 'active' })).plan,
    runtimeOffer,
    runtimeLimit: { kind: 'amount' as const, amount: 2500 },
    usageSubscriptionId: 'sub_usage',
    isUsageSubscriptionPastDue: true,
  }
  const kept = {
    runtimeOffer,
    runtimeLimit: { kind: 'amount', amount: 2500 },
    usageSubscriptionId: 'sub_usage',
    isUsageSubscriptionPastDue: true,
  }
  expect(projectedPlanOf(team, subscription({ providerStatus: 'past_due' })).plan).toMatchObject(kept)
  expect(projectedPlanOf(team, subscription({ providerStatus: 'canceled' })).plan).toMatchObject({
    plan: 'starter',
    ...kept,
  })
})

test('each subscription of extra hours that replaces an ended one is created under its own key, and a past-due pause outlives the one that ended unpaid', () => {
  const team = { ...starter, plan: 'team' as const, subscriptionId: 'sub_team' }
  const first = { ...team, usageSubscriptionId: 'sub_usage_1', isUsageSubscriptionPastDue: true }
  expect(usageSubscriptionKeyOf(team, 'sub_team')).toBe('usage-subscription-sub_team')
  const ended = withUsageSubscriptionEnded(first)
  expect(ended).toMatchObject({
    usageSubscriptionId: null,
    isUsageSubscriptionPastDue: true,
    endedUsageSubscriptionId: 'sub_usage_1',
  })
  expect(usageSubscriptionKeyOf(ended, 'sub_team')).toBe('usage-subscription-sub_team-after-sub_usage_1')
  const second = withUsageSubscriptionEnded({ ...ended, usageSubscriptionId: 'sub_usage_2' })
  expect(usageSubscriptionKeyOf(second, 'sub_team')).toBe('usage-subscription-sub_team-after-sub_usage_2')
  expect(withUsageSubscriptionEnded(second).endedUsageSubscriptionId).toBe('sub_usage_2')
})
