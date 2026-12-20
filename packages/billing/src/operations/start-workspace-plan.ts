import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'
import type { Billing } from '../domain/billing.ts'
import { startingPlanOf } from '../domain/plans.ts'

type Dependencies = { transactor: WorkspacePlanTransactor }

export const startWorkspacePlan = ({ transactor }: Dependencies, { billing }: { billing: Billing }) =>
  transactor.run(async (plans) => {
    const starting = startingPlanOf(billing)
    if (starting) await plans.save(starting)
  })
