import type { RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import { requirePermissionIn } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { installHostClaimLifetimeMilliseconds } from '../domain/claim.ts'
import { createdHostOf, machineJobTypes, machineTransitioned, unpairedFailure } from '../domain/created-host.ts'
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
    const hasMachine = host.machineState === 'stopped' || (await runtimeHosts.machineIdOf(host)) !== undefined
    if (hasMachine && host.machineFailure === unpairedFailure) throw new MachineBeingDeleted()
    const next = machineTransitioned(host, hasMachine ? 'starting' : 'creating', input.now)
    await runtimeHosts.save(
      hasMachine
        ? next
        : { ...next, status: 'waiting', claimExpiresAt: input.now + installHostClaimLifetimeMilliseconds },
    )
    await jobs.enqueue(input.workspaceId, hasMachine ? machineJobTypes.start : machineJobTypes.create, {
      hostId: host.id,
    })
  })
