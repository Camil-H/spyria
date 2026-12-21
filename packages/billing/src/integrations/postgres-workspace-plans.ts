import type { ServerTransaction } from '@rocicorp/zero'
import type { WorkspaceId } from '@spyria/kernel'
import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'

const savePlanStatement = `
  insert into workspace_plans (workspace_id, plan, included_runtime_hours, self_serve_creator_id, changed_at)
  values ($1, $2, $3::jsonb, $4, now())
  on conflict (workspace_id) do update
  set plan = excluded.plan, included_runtime_hours = excluded.included_runtime_hours, changed_at = excluded.changed_at`

const starterCreatedByStatement = `
  select 1 from workspace_plans where self_serve_creator_id = $1 and plan = 'starter' limit 1`

export const createPostgresWorkspacePlanTransactor = (
  tx: ServerTransaction,
  workspaceId: WorkspaceId,
): WorkspacePlanTransactor => ({
  run: (work) =>
    work({
      save: async ({ plan, includedRuntimeHours }, selfServeCreator) => {
        await tx.dbTransaction.query(savePlanStatement, [
          workspaceId,
          plan,
          includedRuntimeHours === null ? null : JSON.stringify(includedRuntimeHours),
          selfServeCreator ?? null,
        ])
      },
      hasStarterCreatedBy: async (creator) =>
        [...(await tx.dbTransaction.query(starterCreatedByStatement, [creator]))].length > 0,
    }),
})
