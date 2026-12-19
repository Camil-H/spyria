import type { RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import { requirePermissionIn } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { createdHostOf, type MachineSize } from '../domain/created-host.ts'
import { assertNotRemoved } from '../domain/runtime-host.ts'

type Input = {
  workspaceId: WorkspaceId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
  size: MachineSize
  idleStopMinutes: number | null
}

export const editCreatedHost = ({ transactor }: { transactor: RuntimeTransactor }, input: Input) =>
  transactor.run(async ({ runtimeHosts }) => {
    requirePermissionIn(input.permissions, 'runtimes.manage')
    const host = createdHostOf(assertNotRemoved(await runtimeHosts.get(input.workspaceId, input.hostId)))
    await runtimeHosts.save({
      ...host,
      machinePendingSize: input.size === host.machineSize ? null : input.size,
      idleStopMinutes: input.idleStopMinutes,
    })
  })
