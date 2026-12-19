import type { RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import { requirePermissionIn } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { createdHostOf, machineReconcileJobType, wanting, withMachineState } from '../domain/created-host.ts'
import { MachineBeingDeleted } from '../domain/errors.ts'
import { assertNotRemoved } from '../domain/runtime-host.ts'

type Input = {
  workspaceId: WorkspaceId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
  now: number
}

export const startCreatedHost = ({ transactor }: { transactor: RuntimeTransactor }, input: Input) =>
  transactor.run(async ({ runtimeHosts, jobs }) => {
    requirePermissionIn(input.permissions, 'runtimes.manage')
    const host = createdHostOf(assertNotRemoved(await runtimeHosts.get(input.workspaceId, input.hostId)))
    if (host.machineState !== 'failed' && host.machineState !== 'stopped') return
    if (host.machineDesiredState === 'absent') throw new MachineBeingDeleted()
    await runtimeHosts.save(withMachineState(wanting(host, 'running'), 'starting', input.now))
    await jobs.enqueue(input.workspaceId, machineReconcileJobType, { hostId: host.id })
  })
