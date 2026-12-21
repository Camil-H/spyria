import type { ServerTransaction } from '@rocicorp/zero'
import type { MemberId, WorkspaceId } from '@spyria/kernel'
import type { Billing } from '../domain/billing.ts'
import { createPostgresWorkspacePlanTransactor } from '../integrations/postgres-workspace-plans.ts'
import { setWorkspacePlanByOperator } from '../operations/set-workspace-plan-by-operator.ts'
import { startWorkspacePlan } from '../operations/start-workspace-plan.ts'

export const setWorkspacePlanByOperatorIn = (tx: ServerTransaction, workspace: WorkspaceId, plan: unknown) =>
  setWorkspacePlanByOperator({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, { plan })

export const startWorkspacePlanIn = (
  tx: ServerTransaction,
  workspace: WorkspaceId,
  start: { billing: Billing; selfServeCreator?: MemberId },
) => startWorkspacePlan({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, start)
