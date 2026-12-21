import type { Transactor } from '@spyria/kernel'
import type {
  JobQueue,
  PlanLimits,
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
}

export type RuntimeTransactor = Transactor<UnitOfWork>
