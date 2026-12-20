import type { Transactor } from '@spyria/kernel'
import type { WorkspacePlan } from '../domain/plans.ts'

export type WorkspacePlans = {
  save(plan: WorkspacePlan): Promise<void>
}

export type WorkspacePlanTransactor = Transactor<WorkspacePlans>
