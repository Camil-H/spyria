import type { MemberId, Transactor } from '@spyria/kernel'
import type { WorkspacePlan, WorkspacePlanName } from '../domain/plans.ts'

export type WorkspacePlans = {
  save(plan: WorkspacePlan, selfServeCreator?: MemberId): Promise<void>
  hasStarterCreatedBy(creator: MemberId): Promise<boolean>
  lockPlanName(): Promise<WorkspacePlanName | undefined>
}

export type WorkspacePlanTransactor = Transactor<WorkspacePlans>
