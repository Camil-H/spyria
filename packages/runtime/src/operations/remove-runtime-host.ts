import type { MemberId, RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import type { RuntimeTransactor, UnitOfWork } from '../contracts/transactor.ts'
import { isCreatedHost, machineJobTypes } from '../domain/created-host.ts'
import { transitioned } from '../domain/runtime.ts'
import { assertCanManage, assertNotRemoved, type RuntimeHost } from '../domain/runtime-host.ts'

type Dependencies = { transactor: RuntimeTransactor }
type Input = {
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
  deleteRuntimes: boolean
  now: number
}

export const retireHost = async (
  { runtimeHosts, runtimes, warmRuntimes }: Pick<UnitOfWork, 'runtimeHosts' | 'runtimes' | 'warmRuntimes'>,
  host: RuntimeHost,
  now: number,
) => {
  await runtimeHosts.save({ ...host, removedAt: now })
  for (const warm of await warmRuntimes.lockOnHost(host.workspaceId, host.id)) await warmRuntimes.delete(warm)
  for (const runtime of await runtimes.lockOnHost(host.workspaceId, host.id))
    if (runtime.failure !== 'lost') await runtimes.save(transitioned(runtime, 'failed', now, 'lost'))
}

export const removeRuntimeHost = (
  { transactor }: Dependencies,
  { workspaceId, memberId, permissions, hostId, deleteRuntimes, now }: Input,
) =>
  transactor.run(async (unitOfWork) => {
    const host = assertCanManage(
      assertNotRemoved(await unitOfWork.runtimeHosts.get(workspaceId, hostId)),
      memberId,
      permissions,
    )
    const isCreated = isCreatedHost(host)
    await retireHost(unitOfWork, { ...host, deleteRuntimesOnRemoval: deleteRuntimes || isCreated }, now)
    if (isCreated) await unitOfWork.jobs.enqueue(workspaceId, machineJobTypes.remove, { hostId })
  })
