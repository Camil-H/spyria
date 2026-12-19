import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { UnitOfWork } from '../contracts/transactor.ts'
import { isCreatedHost, isWakeable, machineJobTypes, machineTransitioned } from '../domain/created-host.ts'
import type { RuntimeHost } from '../domain/runtime-host.ts'

const startingStates = new Set(['creating', 'starting'])

const wake = async ({ runtimeHosts, jobs }: UnitOfWork, host: RuntimeHost, now: number) => {
  if (!isCreatedHost(host)) return false
  if (startingStates.has(host.machineState)) return true
  if (!isWakeable(host)) return false
  await runtimeHosts.save(machineTransitioned(host, 'starting', now))
  await jobs.enqueue(host.workspaceId, machineJobTypes.start, { hostId: host.id })
  return true
}

export const wakeHostOf = async (
  unitOfWork: UnitOfWork,
  { workspaceId, hostId }: { workspaceId: WorkspaceId; hostId: RuntimeHostId | null },
  now: number,
) => {
  const host = hostId && (await unitOfWork.runtimeHosts.find(workspaceId, hostId))
  return host ? wake(unitOfWork, host, now) : false
}

export const wakeAnyCreatedHost = async (unitOfWork: UnitOfWork, workspaceId: WorkspaceId, now: number) => {
  const createdHosts = await unitOfWork.runtimeHosts.listCreated(workspaceId)
  const alreadyStarting = createdHosts.some((host) => isCreatedHost(host) && startingStates.has(host.machineState))
  if (alreadyStarting) return true
  const [stopped] = createdHosts.filter(isWakeable)
  return stopped ? wake(unitOfWork, await unitOfWork.runtimeHosts.get(workspaceId, stopped.id), now) : false
}
