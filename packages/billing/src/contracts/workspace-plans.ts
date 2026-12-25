import type { MemberId, Transactor } from '@spyria/kernel'
import type { WorkspacePlan, WorkspacePlanName } from '../domain/plans.ts'
import type { SubscriptionStatus } from '../domain/subscription.ts'

export type WorkspacePlans = {
  save(plan: WorkspacePlan, selfServeCreator?: MemberId): Promise<void>
  hasStarterCreatedBy(creator: MemberId): Promise<boolean>
  lockPlanName(): Promise<WorkspacePlanName | undefined>
  lockSubscriptionStatus(): Promise<SubscriptionStatus | null | undefined>
  detachSubscription(): Promise<void>
}

export type WorkspacePlanTransactor = Transactor<WorkspacePlans>
