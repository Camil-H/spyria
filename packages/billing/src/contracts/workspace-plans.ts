import type { Transactor } from '@spyria/kernel'
import type { WorkspacePlan, WorkspacePlanName } from '../domain/plans.ts'

export type WorkspacePlans = {
  save(plan: WorkspacePlan): Promise<void>
  lockPlanName(): Promise<WorkspacePlanName | undefined>
}

export type WorkspacePlanTransactor = Transactor<WorkspacePlans>
