import type { RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import { requirePermissionIn } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { canRestartNow, createdHostOf, machineJobTypes, machineTransitioned } from '../domain/created-host.ts'
import { RestartRefused } from '../domain/errors.ts'
import { assertNotRemoved } from '../domain/runtime-host.ts'

type Input = {
  workspaceId: WorkspaceId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
  now: number
}

export const restartCreatedHost = ({ transactor }: { transactor: RuntimeTransactor }, input: Input) =>
  transactor.run(async ({ runtimeHosts, runtimes, jobs }) => {
    requirePermissionIn(input.permissions, 'runtimes.manage')
    const host = createdHostOf(assertNotRemoved(await runtimeHosts.get(input.workspaceId, input.hostId)))
    if (!canRestartNow(host, await runtimes.lockOnHost(input.workspaceId, host.id))) throw new RestartRefused()
    await runtimeHosts.save(machineTransitioned(host, 'stopping', input.now))
    await jobs.enqueue(input.workspaceId, machineJobTypes.stop, { hostId: host.id, thenStart: true })
  })
