import type { MemberId, Transactor, WorkspacePermission } from '@spyria/kernel'
import type { PlanBilling } from '../domain/plan-billing.ts'
import type { HostSize } from '../domain/plans.ts'
import type { SizeFigures } from '../domain/runtime-hours.ts'
import type { ProviderInvoice } from '../domain/subscription.ts'

export type { PlanBilling }

export type SeatPurchase = Readonly<{
  id: string
  subscriptionId: string
  memberId: MemberId | null
  purchasedBy: MemberId
  seats: number
  seatsAfter: number
  purchasedAt: Date
  proratedFrom: Date
}>

export type SeatPurchaseNotice = SeatPurchase & Readonly<{ memberName: string | null }>

export type BillingLedger = {
  permissions(memberId: MemberId): Promise<readonly WorkspacePermission[]>
  lockPlan(): Promise<PlanBilling | undefined>
  savePlan(plan: PlanBilling): Promise<void>
  customerId(): Promise<string | null>
  saveCustomer(customerId: string): Promise<void>
  hasTrialClaim(address: string): Promise<boolean>
  claimTrial(address: string, now: Date): Promise<void>
  memberContact(memberId: MemberId): Promise<{ name: string; email: string }>
  workspace(): Promise<{ id: string; name: string }>
  countSeatsInUse(): Promise<number>
  countPendingInvites(): Promise<number>
  recordPurchase(purchase: SeatPurchase): Promise<void>
  unsentPurchases(subscriptionId: string): Promise<readonly SeatPurchase[]>
  markPurchaseSent(id: string, now: Date): Promise<void>
  purchaseNotices(): Promise<readonly SeatPurchaseNotice[]>
  dismissPurchase(id: string, now: Date): Promise<void>
  recordEvent(event: { id: string; type: string }, now: Date): Promise<'recorded' | 'duplicate' | 'unknown_workspace'>
  saveInvoice(invoice: ProviderInvoice, now: Date): Promise<void>
  endExternalGuestAccess(now: Date): Promise<void>
  sendSeatsLater(): Promise<void>
  checkGraceAt(deadline: Date): Promise<void>
  stopHostsLater(): Promise<void>
  cancelSubscriptionLater(): Promise<void>
  isBeingErased(): Promise<boolean>
  removeKeptHostsAt(deadline: Date): Promise<void>
  sweepLater(): Promise<void>
  readPlan(): Promise<PlanBilling | undefined>
  teamHostSecondsUntilNow(from: Date, until: Date): Promise<SizeFigures>
  lastTeamHostSecond(): Promise<Date | null>
  lastRuntimeReportDay(): Promise<Date | null>
  lastMeterEventSentAt(): Promise<Date | null>
  reportedRuntimeSeconds(from: Date, before: Date): Promise<SizeFigures>
  recordRuntimeReport(report: RuntimeReport, now: Date): Promise<void>
  nextUnsentRuntimeReport(scope: {
    after: RuntimeReport | undefined
    attemptedSince: Date
  }): Promise<RuntimeReport | undefined>
  markRuntimeReportAttempted(report: RuntimeReport, now: Date): Promise<{ isFirstAttempt: boolean }>
  clearRuntimeReportAttempt(report: RuntimeReport): Promise<void>
  markRuntimeReportSent(report: RuntimeReport, now: Date): Promise<void>
  settleUnconfirmedRuntimeReports(attemptedBefore: Date, now: Date): Promise<readonly RuntimeReport[]>
  sendRuntimeReportsLater(delayMilliseconds: number): Promise<void>
  hasUnsentRuntimeReports(): Promise<boolean>
  startUsageSubscriptionLater(): Promise<void>
}

export type RuntimeReport = Readonly<{ day: Date; size: HostSize; seconds: number }>

export type BillingTransactor = Transactor<BillingLedger>
