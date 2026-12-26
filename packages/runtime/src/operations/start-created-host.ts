import type { MemberId, RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import { requirePermissionIn } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { createdHostOf, requireHoursLeft, sizeAtStartOf, wanting, withMachineState } from '../domain/created-host.ts'
import { MachineBeingDeleted } from '../domain/errors.ts'
import { hostAuditEventOf } from '../domain/runtime-audit.ts'
import { assertNotRemoved } from '../domain/runtime-host.ts'
import { reconcileLater } from './reconcile-later.ts'

type Input = {
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
  now: number
}

export const startCreatedHost = ({ transactor }: { transactor: RuntimeTransactor }, input: Input) =>
  transactor.run(async ({ runtimeHosts, jobs, planLimits, auditEvents }) => {
    requirePermissionIn(input.permissions, 'runtimes.manage')
    const host = createdHostOf(assertNotRemoved(await runtimeHosts.get(input.workspaceId, input.hostId)))
    if (host.machineState !== 'failed' && host.machineState !== 'stopped') return
    if (host.machineDesiredState === 'absent') throw new MachineBeingDeleted()
    requireHoursLeft(sizeAtStartOf(host), await planLimits.usedUpHostSizes(input.workspaceId, input.now))
    await runtimeHosts.save(withMachineState(wanting(host, 'running'), 'starting', input.now))
    await reconcileLater(jobs, host)
    await auditEvents.record(hostAuditEventOf('runtime_host.started', host, input.memberId))
  })
