import type { MemberId, RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import type { RuntimeTransactor, UnitOfWork } from '../contracts/transactor.ts'
import { isCreatedHost, wanting, withMachineState } from '../domain/created-host.ts'
import { transitioned } from '../domain/runtime.ts'
import { hostAuditEventOf, isWorkspaceHost } from '../domain/runtime-audit.ts'
import { assertCanManage, assertNotRemoved, type RuntimeHost } from '../domain/runtime-host.ts'
import { reconcileLater } from './reconcile-later.ts'

type Dependencies = { transactor: RuntimeTransactor }
type Input = {
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
  deleteRuntimes: boolean
  now: number
}

const retiredOf = (host: RuntimeHost, now: number): RuntimeHost =>
  isCreatedHost(host)
    ? { ...withMachineState(wanting(host, 'absent'), 'stopping', now), deleteRuntimesOnRemoval: true, removedAt: now }
    : { ...host, removedAt: now }

export const retireHost = async (
  {
    runtimeHosts,
    runtimes,
    warmRuntimes,
    jobs,
  }: Pick<UnitOfWork, 'runtimeHosts' | 'runtimes' | 'warmRuntimes' | 'jobs'>,
  host: RuntimeHost,
  now: number,
) => {
  await runtimeHosts.save(retiredOf(host, now))
  for (const warm of await warmRuntimes.lockOnHost(host.workspaceId, host.id)) await warmRuntimes.delete(warm)
  for (const runtime of await runtimes.lockOnHost(host.workspaceId, host.id))
    if (runtime.failure !== 'lost') await runtimes.save(transitioned(runtime, 'failed', now, 'lost'))
  if (isCreatedHost(host)) await reconcileLater(jobs, host)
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
    await retireHost(unitOfWork, { ...host, deleteRuntimesOnRemoval: deleteRuntimes }, now)
    if (isWorkspaceHost(host))
      await unitOfWork.auditEvents.record(hostAuditEventOf('runtime_host.removed', host, memberId, { deleteRuntimes }))
  })
