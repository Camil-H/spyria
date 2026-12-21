import type { Transaction } from '@rocicorp/zero'
import type { WorkspaceId } from '@spyria/kernel'
import type { WorkspacePlanTransactor } from '../contracts/workspace-plans.ts'
import type { WorkspacePlanName } from '../domain/plans.ts'

const savePlanStatement = `
  insert into workspace_plans (workspace_id, plan, included_runtime_hours, changed_at)
  values ($1, $2, $3::jsonb, now())
  on conflict (workspace_id) do update
  set plan = excluded.plan, included_runtime_hours = excluded.included_runtime_hours, changed_at = excluded.changed_at`

const lockPlanStatement = 'select plan from workspace_plans where workspace_id = $1 for update'

const onServer = async <Row>(tx: Transaction, statement: string, parameters: unknown[]) =>
  (tx.location === 'server' ? [...(await tx.dbTransaction.query(statement, parameters))] : []) as Row[]

export const createPostgresWorkspacePlanTransactor = (
  tx: Transaction,
  workspaceId: WorkspaceId,
): WorkspacePlanTransactor => ({
  run: (work) =>
    work({
      save: async ({ plan, includedRuntimeHours }) => {
        await onServer(tx, savePlanStatement, [
          workspaceId,
          plan,
          includedRuntimeHours === null ? null : JSON.stringify(includedRuntimeHours),
        ])
      },
      lockPlanName: async () =>
        (await onServer<{ plan: WorkspacePlanName }>(tx, lockPlanStatement, [workspaceId]))[0]?.plan,
    }),
})
