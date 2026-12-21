import type { MemberId, Transactor } from '@spyria/kernel'
import type { WorkspacePlan } from '../domain/plans.ts'

export type WorkspacePlans = {
  save(plan: WorkspacePlan, selfServeCreator?: MemberId): Promise<void>
  hasStarterCreatedBy(creator: MemberId): Promise<boolean>
}

export type WorkspacePlanTransactor = Transactor<WorkspacePlans>
