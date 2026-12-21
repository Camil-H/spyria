import type { Transaction } from '@rocicorp/zero'
import { hasStarterCreatedBy, lockWorkspacePlanName, saveWorkspacePlan } from '@spyria/db/server-writes'
import type { WorkspaceId } from '@spyria/kernel'
import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'

export const createPostgresWorkspacePlanTransactor = (
  tx: Transaction,
  workspaceId: WorkspaceId,
): WorkspacePlanTransactor => ({
  run: (work) =>
    work({
      save: async (plan, selfServeCreator) => {
        await saveWorkspacePlan(tx, workspaceId, plan, selfServeCreator ?? null)
      },
      hasStarterCreatedBy: async (creator) => Boolean(await hasStarterCreatedBy(tx, creator)),
      lockPlanName: () => lockWorkspacePlanName(tx, workspaceId),
    }),
})
