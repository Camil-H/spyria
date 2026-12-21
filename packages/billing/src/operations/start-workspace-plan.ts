import type { MemberId } from '@spyria/kernel'
import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'
import type { Billing } from '../domain/billing.ts'
import { FreeWorkspaceAlreadyCreated } from '../domain/errors.ts'
import { startingPlanOf } from '../domain/plans.ts'

type Dependencies = { transactor: WorkspacePlanTransactor }

export const startWorkspacePlan = (
  { transactor }: Dependencies,
  { billing, selfServeCreator }: { billing: Billing; selfServeCreator?: MemberId },
) =>
  transactor.run(async (plans) => {
    const starting = startingPlanOf(billing)
    if (!starting) return
    if (selfServeCreator && (await plans.hasStarterCreatedBy(selfServeCreator))) throw new FreeWorkspaceAlreadyCreated()
    await plans.save(starting, selfServeCreator)
  })
