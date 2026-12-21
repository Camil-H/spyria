import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'
import { workspacePlanFrom } from '../domain/plans.ts'

type Dependencies = { transactor: WorkspacePlanTransactor }

export const setWorkspacePlanByOperator = ({ transactor }: Dependencies, { plan }: { plan: unknown }) =>
  transactor.run(async (plans) => {
    const chosen = workspacePlanFrom(plan)
    await plans.save(chosen)
    return chosen
  })
