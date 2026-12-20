import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { JobQueue } from '../contracts/repositories.ts'
import { machineReconcileJobType } from '../domain/created-host.ts'

export const reconcileLater = (
  jobs: JobQueue,
  host: { workspaceId: WorkspaceId; id: RuntimeHostId },
  { bringsQueuedForward = true, pass = 0, delayMilliseconds = 0 } = {},
) =>
  jobs.enqueue(
    host.workspaceId,
    machineReconcileJobType,
    pass === 0 ? { hostId: host.id } : { hostId: host.id, pass },
    delayMilliseconds,
    { key: `created-host/${host.id}`, bringsQueuedForward },
  )
