import type { Transaction } from '@rocicorp/zero'
import {
  enqueueJob,
  lastTeamHostSecondOf,
  lockWorkspacePlanName,
  recordWorkspacePlanChange,
  teamHostSecondsOf,
} from '@spyria/db/server-writes'
import { externalGuestRoleId, memberId, type WorkspaceId, type WorkspacePermission } from '@spyria/kernel'
import type {
  BillingLedger,
  BillingTransactor,
  PlanBilling,
  RuntimeReport,
  SeatPurchase,
} from '../contracts/billing-ledger.ts'
import {
  billingActorId,
  billingJobTypes,
  graceDeadlineSerialKey,
  keptHostsSerialKey,
  runtimeReportsSerialKey,
  sendSeatsSerialKey,
  usageSubscriptionSerialKey,
} from '../domain/jobs.ts'
import type { HostSize } from '../domain/plans.ts'
import type { RuntimeLimit, RuntimeOffer, SizeFigures } from '../domain/runtime-hours.ts'

const sweepIntervalMilliseconds = 24 * 60 * 60 * 1000
const epochOf = (column: string, name: string) => `(extract(epoch from ${column}) * 1000)::float8 as "${name}"`
const dateOf = (epochMilliseconds: number | null) => (epochMilliseconds === null ? null : new Date(epochMilliseconds))

const permissionsStatement = `
  select permission.permission from memberships member
  join workspace_role_permissions permission
    on permission.workspace_id = member.workspace_id and permission.role_id = member.role
  where member.workspace_id = $1 and member.user_id = $2 and member.removed_at is null
    and (member.access_expires_at is null or member.access_expires_at > now())`

const planStatement = `
  select plan, subscription_status as status, billing_interval as interval,
    provider_subscription_id as "subscriptionId", seats_paid as "seatsPaid", seats_at_renewal as "seatsAtRenewal",
    ${epochOf('trial_ends_at', 'trialEndsAt')}, ${epochOf('current_period_start', 'currentPeriodStart')},
    ${epochOf('current_period_end', 'currentPeriodEnd')}, ${epochOf('grace_ends_at', 'graceEndsAt')},
    ${epochOf('fell_to_starter_at', 'fellToStarterAt')}, runtime_offer as "runtimeOffer",
    runtime_limit as "runtimeLimitKind", runtime_limit_amount as "runtimeLimitAmount",
    usage_subscription_id as "usageSubscriptionId",
    is_usage_subscription_past_due as "isUsageSubscriptionPastDue",
    ended_usage_subscription_id as "endedUsageSubscriptionId"
  from workspace_plans where workspace_id = $1`

const savePlanStatement = `
  update workspace_plans set plan = $2, subscription_status = $3, billing_interval = $4,
    provider_subscription_id = $5, trial_ends_at = $6::timestamptz, current_period_start = $7::timestamptz,
    current_period_end = $8::timestamptz, seats_paid = $9, seats_at_renewal = $10, grace_ends_at = $11::timestamptz,
    fell_to_starter_at = $12::timestamptz, runtime_offer = $13::jsonb, runtime_limit = $14, runtime_limit_amount = $15,
    usage_subscription_id = $16, is_usage_subscription_past_due = $17,
    ended_usage_subscription_id = $18,
    changed_at = case when plan = $2 then changed_at else now() end
  where workspace_id = $1`

const seatsInUseStatement = `
  select count(*)::int as count from memberships
  where workspace_id = $1 and removed_at is null and (access_expires_at is null or access_expires_at > now())`

const pendingInvitesStatement = `
  select count(*)::int as count from invitations
  where workspace_id = $1 and revoked_at is null and accepted_at is null and expires_at > now()`

const purchaseColumns = `
  purchase.id, purchase.subscription_id as "subscriptionId", purchase.member_id as "memberId", purchase.purchased_by as "purchasedBy", purchase.seats,
  purchase.seats_after as "seatsAfter", ${epochOf('purchase.purchased_at', 'purchasedAt')},
  ${epochOf('purchase.prorated_from', 'proratedFrom')}`

const recordEventStatement = `
  insert into billing_events (workspace_id, provider_event_id, type, received_at)
  select workspace_id, $2, $3, $4::timestamptz from workspaces where workspace_id = $1
  on conflict (provider_event_id) do nothing
  returning provider_event_id`

const saveInvoiceStatement = `
  insert into billing_invoices
    (workspace_id, provider_invoice_id, status, amount_due, currency, first_failed_at, paid_at, updated_at)
  values ($1, $2, $3, $4, $5, case when $6::boolean then $7::timestamptz end,
    case when $3 = 'paid' then $7::timestamptz end, $7::timestamptz)
  on conflict (provider_invoice_id) do update set status = excluded.status, amount_due = excluded.amount_due,
    first_failed_at = coalesce(billing_invoices.first_failed_at, excluded.first_failed_at),
    paid_at = coalesce(billing_invoices.paid_at, excluded.paid_at), updated_at = excluded.updated_at
  where billing_invoices.workspace_id = excluded.workspace_id`

const endGuestAccessStatement = `
  with ended as (
    update memberships set access_expires_at = $2::timestamptz
    where workspace_id = $1 and role = '${externalGuestRoleId}' and removed_at is null
      and (access_expires_at is null or access_expires_at > $2::timestamptz)
    returning user_id)
  insert into workspace_events (workspace_id, id, type, actor_kind, actor_id, payload, created_at)
  select $1, gen_random_uuid()::text, 'member.access_changed', 'system', '${billingActorId}',
    jsonb_build_object('memberId', user_id, 'accessExpiresAt', $3::float8), $2::timestamptz
  from ended`

type PlanRow = Omit<
  PlanBilling,
  'trialEndsAt' | 'currentPeriodStart' | 'currentPeriodEnd' | 'graceEndsAt' | 'fellToStarterAt' | 'runtimeLimit'
> & {
  runtimeLimitKind: RuntimeLimit['kind']
  runtimeLimitAmount: number | null
  runtimeOffer: RuntimeOffer | null
} & Record<'trialEndsAt' | 'currentPeriodStart' | 'currentPeriodEnd' | 'graceEndsAt' | 'fellToStarterAt', number | null>

type PurchaseRow = Omit<SeatPurchase, 'purchasedAt' | 'proratedFrom'> & { purchasedAt: number; proratedFrom: number }

const purchaseOf = (row: PurchaseRow): SeatPurchase => ({
  ...row,
  memberId: row.memberId === null ? null : memberId(row.memberId),
  purchasedBy: memberId(row.purchasedBy),
  purchasedAt: new Date(row.purchasedAt),
  proratedFrom: new Date(row.proratedFrom),
})

const runtimeLimitOf = (kind: RuntimeLimit['kind'], amount: number | null): RuntimeLimit =>
  kind === 'amount' && amount !== null ? { kind, amount } : { kind: kind === 'none' ? 'none' : 'default' }

const planOf = ({ runtimeLimitKind, runtimeLimitAmount, ...row }: PlanRow): PlanBilling => ({
  ...row,
  runtimeLimit: runtimeLimitOf(runtimeLimitKind, runtimeLimitAmount),
  trialEndsAt: dateOf(row.trialEndsAt),
  currentPeriodStart: dateOf(row.currentPeriodStart),
  currentPeriodEnd: dateOf(row.currentPeriodEnd),
  graceEndsAt: dateOf(row.graceEndsAt),
  fellToStarterAt: dateOf(row.fellToStarterAt),
})

const sizeFiguresOf = (rows: readonly { size: HostSize; seconds: number }[]): SizeFigures => {
  const secondsOf = (size: HostSize) => rows.find((row) => row.size === size)?.seconds ?? 0
  return { small: secondsOf('small'), medium: secondsOf('medium'), large: secondsOf('large') }
}

type ReportRow = { day: number; size: HostSize; seconds: number }

const reportOf = (row: ReportRow): RuntimeReport => ({ day: new Date(row.day), size: row.size, seconds: row.seconds })

const isoOf = (instant: Date | null) => instant?.toISOString() ?? null

export const createPostgresBillingLedger = (tx: Transaction, workspaceId: WorkspaceId): BillingLedger => {
  const query = async <Row>(statement: string, parameters: unknown[] = []) =>
    (tx.location === 'server'
      ? [...(await tx.dbTransaction.query(statement, [workspaceId, ...parameters]))]
      : []) as Row[]
  const countOf = async (statement: string) => (await query<{ count: number }>(statement))[0]?.count ?? 0
  const enqueue = async (type: string, delayMilliseconds: number, serialKey?: string) => {
    await enqueueJob(tx, {
      workspaceId,
      type,
      payload: {},
      delayMilliseconds: Math.max(delayMilliseconds, 0),
      serialKey,
    })
  }
  const enqueueAt = async (type: string, deadline: Date, serialKey: string) => {
    const [transactionStart] = await query<{ milliseconds: number }>(
      `select $1::text as workspace_id, (extract(epoch from now()) * 1000)::float8 as milliseconds`,
    )
    await enqueue(type, deadline.getTime() - (transactionStart?.milliseconds ?? Date.now()), serialKey)
  }
  return {
    permissions: async (member) =>
      (await query<{ permission: WorkspacePermission }>(permissionsStatement, [member])).map(
        ({ permission }) => permission,
      ),
    lockPlan: async () => {
      await lockWorkspacePlanName(tx, workspaceId)
      const [row] = await query<PlanRow>(planStatement)
      return row && planOf(row)
    },
    readPlan: async () => {
      const [row] = await query<PlanRow>(planStatement)
      return row && planOf(row)
    },
    savePlan: async (plan) => {
      await query(savePlanStatement, [
        plan.plan,
        plan.status,
        plan.interval,
        plan.subscriptionId,
        isoOf(plan.trialEndsAt),
        isoOf(plan.currentPeriodStart),
        isoOf(plan.currentPeriodEnd),
        plan.seatsPaid,
        plan.seatsAtRenewal,
        isoOf(plan.graceEndsAt),
        isoOf(plan.fellToStarterAt),
        plan.runtimeOffer === null ? null : JSON.stringify(plan.runtimeOffer),
        plan.runtimeLimit.kind,
        plan.runtimeLimit.kind === 'amount' ? plan.runtimeLimit.amount : null,
        plan.usageSubscriptionId,
        plan.isUsageSubscriptionPastDue,
        plan.endedUsageSubscriptionId,
      ])
      await recordWorkspacePlanChange(tx, workspaceId)
    },
    customerId: async () =>
      (
        await query<{ id: string }>('select provider_customer_id as id from billing_customers where workspace_id = $1')
      )[0]?.id ?? null,
    saveCustomer: async (customerId) => {
      await query(
        `insert into billing_customers (workspace_id, provider_customer_id, created_at) values ($1, $2, now())
         on conflict (workspace_id) do nothing`,
        [customerId],
      )
    },
    hasTrialClaim: async (address) =>
      (
        await query(
          `select 1 from trial_claims where workspace_id = $1
           union all select 1 from users where email = $2 and team_trial_claimed_at is not null limit 1`,
          [address],
        )
      ).length > 0,
    claimTrial: async (address, now) => {
      await query(
        `with workspace_claim as (
           insert into trial_claims (workspace_id, claimed_at) values ($1, $3::timestamptz) on conflict do nothing
         )
         update users set team_trial_claimed_at = coalesce(team_trial_claimed_at, $3::timestamptz) where email = $2`,
        [address, now.toISOString()],
      )
    },
    memberContact: async (member) => {
      const [contact] = await query<{ name: string; email: string }>(
        `select member.display_name as name, users.email from memberships member
         join users on users.id = member.user_id where member.workspace_id = $1 and member.user_id = $2`,
        [member],
      )
      return contact ?? { name: '', email: '' }
    },
    workspace: async () => {
      const [workspace] = await query<{ id: string; name: string }>(
        'select workspace_id as id, name from workspaces where workspace_id = $1',
      )
      return workspace ?? { id: workspaceId, name: '' }
    },
    countSeatsInUse: () => countOf(seatsInUseStatement),
    countPendingInvites: () => countOf(pendingInvitesStatement),
    recordPurchase: async (purchase) => {
      await query(
        `insert into seat_purchases
          (workspace_id, id, subscription_id, member_id, purchased_by, seats, seats_after, purchased_at, prorated_from)
         values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)`,
        [
          purchase.id,
          purchase.subscriptionId,
          purchase.memberId,
          purchase.purchasedBy,
          purchase.seats,
          purchase.seatsAfter,
          purchase.purchasedAt.toISOString(),
          purchase.proratedFrom.toISOString(),
        ],
      )
    },
    unsentPurchases: async (subscriptionId) =>
      (
        await query<PurchaseRow>(
          `select ${purchaseColumns} from seat_purchases purchase
           where purchase.workspace_id = $1 and purchase.sent_at is null and purchase.subscription_id = $2
           order by purchase.purchased_at, purchase.seats_after`,
          [subscriptionId],
        )
      ).map(purchaseOf),
    markPurchaseSent: async (id, now) => {
      await query('update seat_purchases set sent_at = $3::timestamptz where workspace_id = $1 and id = $2', [
        id,
        now.toISOString(),
      ])
    },
    purchaseNotices: async () =>
      (
        await query<PurchaseRow & { memberName: string | null }>(
          `select ${purchaseColumns}, member.display_name as "memberName" from seat_purchases purchase
           left join memberships member on member.workspace_id = purchase.workspace_id
             and member.user_id = purchase.member_id
           where purchase.workspace_id = $1 and purchase.dismissed_at is null
           order by purchase.purchased_at desc limit 20`,
        )
      ).map((row) => ({ ...purchaseOf(row), memberName: row.memberName })),
    dismissPurchase: async (id, now) => {
      await query('update seat_purchases set dismissed_at = $3::timestamptz where workspace_id = $1 and id = $2', [
        id,
        now.toISOString(),
      ])
    },
    isBeingErased: async () =>
      (await query('select 1 from workspaces where workspace_id = $1 and deleted_at is not null and purge_at <= now()'))
        .length > 0,
    recordEvent: async ({ id, type }, now) => {
      if ((await query(recordEventStatement, [id, type, now.toISOString()])).length > 0) return 'recorded'
      return (await query('select 1 from workspaces where workspace_id = $1')).length > 0
        ? 'duplicate'
        : 'unknown_workspace'
    },
    saveInvoice: async (invoice, now) => {
      await query(saveInvoiceStatement, [
        invoice.id,
        invoice.status,
        invoice.amountDue,
        invoice.currency,
        invoice.status === 'open' && invoice.attemptCount > 0,
        now.toISOString(),
      ])
    },
    endExternalGuestAccess: async (now) => {
      await query(endGuestAccessStatement, [now.toISOString(), now.getTime()])
    },
    sendSeatsLater: () => enqueue(billingJobTypes.sendSeats, 0, sendSeatsSerialKey),
    checkGraceAt: (deadline) => enqueueAt(billingJobTypes.graceDeadline, deadline, graceDeadlineSerialKey),
    stopHostsLater: () => enqueue(billingJobTypes.stopHosts, 0),
    cancelSubscriptionLater: () => enqueue(billingJobTypes.cancelForDeletion, 0),
    removeKeptHostsAt: (deadline) => enqueueAt(billingJobTypes.removeKeptHosts, deadline, keptHostsSerialKey),
    sweepLater: () => enqueue(billingJobTypes.sweep, sweepIntervalMilliseconds),
    startUsageSubscriptionLater: () => enqueue(billingJobTypes.usageSubscription, 0, usageSubscriptionSerialKey),
    teamHostSeconds: async (from, to) => sizeFiguresOf(await teamHostSecondsOf(tx, workspaceId, from, to)),
    lastTeamHostSecond: () => lastTeamHostSecondOf(tx, workspaceId),
    lastRuntimeReportDay: async () =>
      dateOf(
        (
          await query<{ day: number | null }>(
            `select ${epochOf('max(day)', 'day')} from runtime_usage_reports where workspace_id = $1`,
          )
        )[0]?.day ?? null,
      ),
    lastMeterEventSentAt: async () =>
      dateOf(
        (
          await query<{ sentAt: number | null }>(
            `select ${epochOf('max(sent_at)', 'sentAt')} from runtime_usage_reports
             where workspace_id = $1 and seconds > 0`,
          )
        )[0]?.sentAt ?? null,
      ),
    reportedRuntimeSeconds: async (from, before) =>
      sizeFiguresOf(
        await query<{ size: HostSize; seconds: number }>(
          `select size, sum(seconds)::int as seconds from runtime_usage_reports
           where workspace_id = $1 and day >= $2::timestamptz and day < $3::timestamptz group by size`,
          [from.toISOString(), before.toISOString()],
        ),
      ),
    recordRuntimeReport: async ({ day, size, seconds }, now) => {
      await query(
        `insert into runtime_usage_reports (workspace_id, day, size, seconds, reported_at, sent_at)
         values ($1, $2::timestamptz, $3, $4::int, $5::timestamptz, case when $4::int = 0 then $5::timestamptz end)
         on conflict do nothing`,
        [day.toISOString(), size, seconds, now.toISOString()],
      )
    },
    nextUnsentRuntimeReport: async ({ after, attemptedSince }) => {
      const [report] = await query<ReportRow>(
        `select ${epochOf('day', 'day')}, size, seconds from runtime_usage_reports
         where workspace_id = $1 and sent_at is null and (attempted_at is null or attempted_at > $4::timestamptz)
           and ($2::timestamptz is null or (day, size) > ($2::timestamptz, $3::text))
         order by day, size limit 1 for update skip locked`,
        [after?.day.toISOString() ?? null, after?.size ?? null, attemptedSince.toISOString()],
      )
      return report && reportOf(report)
    },
    markRuntimeReportAttempted: async ({ day, size }, now) => {
      const [attempt] = await query<{ isFirstAttempt: boolean }>(
        `update runtime_usage_reports set attempted_at = coalesce(attempted_at, $4::timestamptz)
         where workspace_id = $1 and day = $2::timestamptz and size = $3
         returning attempted_at = $4::timestamptz as "isFirstAttempt"`,
        [day.toISOString(), size, now.toISOString()],
      )
      return { isFirstAttempt: attempt?.isFirstAttempt ?? false }
    },
    clearRuntimeReportAttempt: async ({ day, size }) => {
      await query(
        `update runtime_usage_reports set attempted_at = null
         where workspace_id = $1 and day = $2::timestamptz and size = $3 and sent_at is null`,
        [day.toISOString(), size],
      )
    },
    settleUnconfirmedRuntimeReports: async (attemptedBefore, now) =>
      (
        await query<ReportRow>(
          `update runtime_usage_reports set sent_at = $3::timestamptz
           where workspace_id = $1 and sent_at is null and attempted_at <= $2::timestamptz
           returning ${epochOf('day', 'day')}, size, seconds`,
          [attemptedBefore.toISOString(), now.toISOString()],
        )
      ).map(reportOf),
    sendRuntimeReportsLater: (delayMilliseconds) =>
      enqueue(billingJobTypes.sendRuntimeReports, delayMilliseconds, runtimeReportsSerialKey),
    markRuntimeReportSent: async ({ day, size }, now) => {
      await query(
        `update runtime_usage_reports set sent_at = $4::timestamptz
         where workspace_id = $1 and day = $2::timestamptz and size = $3`,
        [day.toISOString(), size, now.toISOString()],
      )
    },
    hasUnsentRuntimeReports: async () =>
      (await query('select 1 from runtime_usage_reports where workspace_id = $1 and sent_at is null limit 1')).length >
      0,
  }
}

export const createPostgresBillingTransactor = (tx: Transaction, workspaceId: WorkspaceId): BillingTransactor => ({
  run: (work) => work(createPostgresBillingLedger(tx, workspaceId)),
})
