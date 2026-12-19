import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { UnitOfWork } from '../contracts/transactor.ts'
import { isComingUp, isWakeable, machineReconcileJobType, wanting } from '../domain/created-host.ts'
import type { RuntimeHost } from '../domain/runtime-host.ts'

const wake = async ({ runtimeHosts, jobs }: UnitOfWork, host: RuntimeHost) => {
  if (isComingUp(host)) return true
  if (!isWakeable(host)) return false
  await runtimeHosts.save(wanting(host, 'running'))
  await jobs.enqueue(host.workspaceId, machineReconcileJobType, { hostId: host.id })
  return true
}

export const wakeHostOf = async (
  unitOfWork: UnitOfWork,
  { workspaceId, hostId }: { workspaceId: WorkspaceId; hostId: RuntimeHostId | null },
) => {
  const host = hostId && (await unitOfWork.runtimeHosts.find(workspaceId, hostId))
  return host ? wake(unitOfWork, await unitOfWork.runtimeHosts.get(workspaceId, host.id)) : false
}

export const wakeAnyCreatedHost = async (unitOfWork: UnitOfWork, workspaceId: WorkspaceId) => {
  const createdHosts = await unitOfWork.runtimeHosts.listCreated(workspaceId)
  if (createdHosts.some(isComingUp)) return true
  const [stopped] = createdHosts.filter(isWakeable)
  return stopped ? wake(unitOfWork, await unitOfWork.runtimeHosts.get(workspaceId, stopped.id)) : false
}
