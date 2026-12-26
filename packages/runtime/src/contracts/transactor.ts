import type { Transactor } from '@spyria/kernel'
import type {
  JobQueue,
  PlanLimits,
  RuntimeAuditLog,
  RuntimeHostRepository,
  RuntimeRepository,
  RuntimeSecrets,
  WarmRuntimeRepository,
  WorkspaceSettings,
} from './repositories.ts'

export type UnitOfWork = {
  runtimeHosts: RuntimeHostRepository
  runtimes: RuntimeRepository
  warmRuntimes: WarmRuntimeRepository
  secrets: RuntimeSecrets
  jobs: JobQueue
  workspaces: WorkspaceSettings
  planLimits: PlanLimits
  auditEvents: RuntimeAuditLog
}

export type RuntimeTransactor = Transactor<UnitOfWork>
