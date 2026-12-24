import type { ServerTransaction, Transaction } from '@rocicorp/zero'
import type { Transact, ZeroContext } from '@spyria/db/zero-queries'
import type { MemberId, WorkspaceId } from '@spyria/kernel'
import type { BillingEventVerifier, BillingProvider } from '../contracts/billing-provider.ts'
import type { Billing } from '../domain/billing.ts'
import { BillingNotOn } from '../domain/errors.ts'
import type { WorkspaceOrigin } from '../domain/plans.ts'
import { createPostgresBillingTransactor } from '../integrations/postgres-billing-ledger.ts'
import { createPostgresWorkspacePlanTransactor } from '../integrations/postgres-workspace-plans.ts'
import { addSeats, dismissSeatPurchase, setSeatsAtRenewal } from '../operations/buy-seats.ts'
import { cancelSubscriptionLater } from '../operations/cancel-deleted-workspace-subscription.ts'
import { lockPlanLimits } from '../operations/lock-plan-limits.ts'
import { readBilling, readSeatNotice } from '../operations/read-billing.ts'
import { readUsedUpHostSizes } from '../operations/read-used-up-host-sizes.ts'
import { receiveBillingEvent } from '../operations/receive-billing-event.ts'
import { setRuntimeLimit } from '../operations/set-runtime-limit.ts'
import { setWorkspacePlanByOperator } from '../operations/set-workspace-plan-by-operator.ts'
import { openBillingPortal, startCheckout } from '../operations/start-checkout.ts'
import { startWorkspacePlan } from '../operations/start-workspace-plan.ts'
import { releaseSeat, takeSeat } from '../operations/take-seat.ts'

export type BillingSettings = Readonly<{
  billing: Billing
  provider?: BillingProvider
  verifier?: BillingEventVerifier
  returnUrlOf: (workspace: WorkspaceId) => string
}>

export const setWorkspacePlanByOperatorIn = (tx: ServerTransaction, workspace: WorkspaceId, plan: unknown) =>
  setWorkspacePlanByOperator({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, { plan })

export const startWorkspacePlanIn = (
  tx: ServerTransaction,
  workspace: WorkspaceId,
  start: { billing: Billing; origin: WorkspaceOrigin; selfServeCreator?: MemberId },
) => startWorkspacePlan({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, start)

export const lockPlanLimitsIn = (tx: Transaction, workspace: WorkspaceId, billing: Billing) =>
  lockPlanLimits({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, { billing })

export const takeSeatIn = async (
  tx: Transaction,
  workspace: WorkspaceId,
  billing: Billing,
  seat: { memberId: MemberId; purchasedBy: MemberId },
) =>
  tx.location === 'server'
    ? takeSeat({ transactor: createPostgresBillingTransactor(tx, workspace) }, { billing, ...seat, now: new Date() })
    : ({ kind: 'free' } as const)

export const cancelSubscriptionOfDeletedWorkspaceIn = async (tx: Transaction, workspace: WorkspaceId) => {
  if (tx.location === 'server')
    await cancelSubscriptionLater({ transactor: createPostgresBillingTransactor(tx, workspace) })
}

export const usedUpHostSizesIn = (tx: Transaction, workspace: WorkspaceId, billing: Billing, now: Date) =>
  readUsedUpHostSizes({ transactor: createPostgresBillingTransactor(tx, workspace) }, { billing, now })

export const releaseSeatIn = async (tx: Transaction, workspace: WorkspaceId, billing: Billing) => {
  if (tx.location === 'server')
    await releaseSeat({ transactor: createPostgresBillingTransactor(tx, workspace) }, { billing })
}

const transactorOf = (transact: Transact, workspace: WorkspaceId) => ({
  run: <Result>(work: Parameters<ReturnType<typeof createPostgresBillingTransactor>['run']>[0]) =>
    transact((tx) => createPostgresBillingTransactor(tx, workspace).run(work)) as Promise<Result>,
})

const providerOf = (settings: BillingSettings) => {
  if (settings.billing === 'off' || !settings.provider) throw new BillingNotOn()
  return settings.provider
}

export const billingFromRequest = (transact: Transact, context: ZeroContext, settings: BillingSettings) =>
  readBilling(
    { transactor: transactorOf(transact, context.workspaceId), provider: settings.provider },
    { billing: settings.billing, memberId: context.userId, now: new Date() },
  )

export const seatNoticeFromRequest = (transact: Transact, context: ZeroContext, settings: BillingSettings) =>
  readSeatNotice(
    { transactor: transactorOf(transact, context.workspaceId) },
    { billing: settings.billing, memberId: context.userId },
  )

export const checkoutFromRequest = (
  transact: Transact,
  context: ZeroContext,
  settings: BillingSettings,
  body: unknown,
) =>
  startCheckout(
    { transactor: transactorOf(transact, context.workspaceId), provider: providerOf(settings) },
    {
      billing: settings.billing,
      memberId: context.userId,
      offer: (body as { offer?: unknown } | null)?.offer,
      returnUrl: settings.returnUrlOf(context.workspaceId),
    },
  )

export const billingPortalFromRequest = (transact: Transact, context: ZeroContext, settings: BillingSettings) =>
  openBillingPortal(
    { transactor: transactorOf(transact, context.workspaceId), provider: providerOf(settings) },
    { memberId: context.userId, returnUrl: settings.returnUrlOf(context.workspaceId) },
  )

export const seatAdditionFromRequest = (transact: Transact, context: ZeroContext, body: unknown) =>
  addSeats(
    { transactor: transactorOf(transact, context.workspaceId) },
    { memberId: context.userId, seats: (body as { seats?: unknown } | null)?.seats, now: new Date() },
  )

export const seatsAtRenewalFromRequest = (transact: Transact, context: ZeroContext, body: unknown) =>
  setSeatsAtRenewal(
    { transactor: transactorOf(transact, context.workspaceId) },
    { memberId: context.userId, seats: (body as { seats?: unknown } | null)?.seats },
  )

export const seatPurchaseDismissalFromRequest = (transact: Transact, context: ZeroContext, body: unknown) =>
  dismissSeatPurchase(
    { transactor: transactorOf(transact, context.workspaceId) },
    { memberId: context.userId, purchaseId: (body as { purchaseId?: unknown } | null)?.purchaseId, now: new Date() },
  )

export const runtimeLimitFromRequest = (transact: Transact, context: ZeroContext, body: unknown) =>
  setRuntimeLimit(
    { transactor: transactorOf(transact, context.workspaceId) },
    { memberId: context.userId, limit: (body as { limit?: unknown } | null)?.limit },
  )

export const billingEventFromRequest = async (
  transact: Transact,
  settings: BillingSettings,
  request: { body: string; signature: string | undefined },
) => {
  if (settings.billing === 'off' || !settings.provider || !settings.verifier) return { outcome: 'ignored' as const }
  return receiveBillingEvent(
    {
      verifier: settings.verifier,
      provider: settings.provider,
      transactorOf: (workspace) => transactorOf(transact, workspace),
    },
    { ...request, now: new Date() },
  )
}
