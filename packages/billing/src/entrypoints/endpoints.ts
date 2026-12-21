import type { ServerTransaction, Transaction } from '@rocicorp/zero'
import type { WorkspaceId } from '@spyria/kernel'
import type { Billing } from '../domain/billing.ts'
import { createPostgresWorkspacePlanTransactor } from '../integrations/postgres-workspace-plans.ts'
import { lockPlanLimits } from '../operations/lock-plan-limits.ts'
import { setWorkspacePlanByOperator } from '../operations/set-workspace-plan-by-operator.ts'
import { startWorkspacePlan } from '../operations/start-workspace-plan.ts'

export const setWorkspacePlanByOperatorIn = (tx: ServerTransaction, workspace: WorkspaceId, plan: unknown) =>
  setWorkspacePlanByOperator({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, { plan })

export const startWorkspacePlanIn = (tx: ServerTransaction, workspace: WorkspaceId, billing: Billing) =>
  startWorkspacePlan({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, { billing })

export const lockPlanLimitsIn = (tx: Transaction, workspace: WorkspaceId, billing: Billing) =>
  lockPlanLimits({ transactor: createPostgresWorkspacePlanTransactor(tx, workspace) }, { billing })
