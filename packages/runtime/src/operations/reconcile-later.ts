import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { JobQueue } from '../contracts/repositories.ts'
import { machineReconcileJobType } from '../domain/created-host.ts'

export const reconcileLater = (
  jobs: JobQueue,
  host: { workspaceId: WorkspaceId; id: RuntimeHostId },
  { bringsQueuedForward = true } = {},
) =>
  jobs.enqueue(host.workspaceId, machineReconcileJobType, { hostId: host.id }, 0, {
    key: `created-host/${host.id}`,
    bringsQueuedForward,
  })
