import type { Transaction } from '@rocicorp/zero'
import {
  detachWorkspaceSubscription,
  hasStarterCreatedBy,
  lockWorkspacePlanName,
  lockWorkspaceSubscriptionStatus,
  saveWorkspacePlan,
} from '@spyria/db/server-writes'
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
      hasStarterCreatedBy: (creator) => hasStarterCreatedBy(tx, creator),
      lockPlanName: () => lockWorkspacePlanName(tx, workspaceId),
      lockSubscriptionStatus: () => lockWorkspaceSubscriptionStatus(tx, workspaceId),
      detachSubscription: async () => {
        await detachWorkspaceSubscription(tx, workspaceId)
      },
    }),
})
