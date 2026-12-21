import type { Transaction } from '@rocicorp/zero'
import { lockWorkspacePlanName, saveWorkspacePlan } from '@spyria/db/server-writes'
import type { WorkspaceId } from '@spyria/kernel'
import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'

export const createPostgresWorkspacePlanTransactor = (
  tx: Transaction,
  workspaceId: WorkspaceId,
): WorkspacePlanTransactor => ({
  run: (work) =>
    work({
      save: async (plan) => {
        await saveWorkspacePlan(tx, workspaceId, plan)
      },
      lockPlanName: () => lockWorkspacePlanName(tx, workspaceId),
    }),
})
