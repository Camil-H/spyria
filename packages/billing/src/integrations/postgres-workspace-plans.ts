import type { ServerTransaction } from '@rocicorp/zero'
import type { WorkspaceId } from '@spyria/kernel'
import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'

const savePlanStatement = `
  insert into workspace_plans (workspace_id, plan, included_runtime_hours, changed_at)
  values ($1, $2, $3::jsonb, now())
  on conflict (workspace_id) do update
  set plan = excluded.plan, included_runtime_hours = excluded.included_runtime_hours, changed_at = excluded.changed_at`

export const createPostgresWorkspacePlanTransactor = (
  tx: ServerTransaction,
  workspaceId: WorkspaceId,
): WorkspacePlanTransactor => ({
  run: (work) =>
    work({
      save: async ({ plan, includedRuntimeHours }) => {
        await tx.dbTransaction.query(savePlanStatement, [
          workspaceId,
          plan,
          includedRuntimeHours === null ? null : JSON.stringify(includedRuntimeHours),
        ])
      },
    }),
})
