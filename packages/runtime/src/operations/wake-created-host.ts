import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { RuntimeTransactor, UnitOfWork } from '../contracts/transactor.ts'
import {
  type CreatedHost,
  type HostWake,
  hoursUsedUpOf,
  isComingUp,
  isWakeable,
  type UsedUpHostSizes,
  wanting,
} from '../domain/created-host.ts'
import type { RuntimeHost } from '../domain/runtime-host.ts'
import { reconcileLater } from './reconcile-later.ts'

const wake = async ({ runtimeHosts, jobs }: UnitOfWork, host: CreatedHost): Promise<HostWake> => {
  await runtimeHosts.save(wanting(host, 'running'))
  await reconcileLater(jobs, host)
  return 'starting'
}

const wakeUnlessUsedUp = async (unitOfWork: UnitOfWork, host: RuntimeHost, now: number): Promise<HostWake> => {
  if (isComingUp(host)) return 'starting'
  if (!isWakeable(host)) return 'none'
  const usedUp = hoursUsedUpOf(host, await unitOfWork.planLimits.usedUpHostSizes(host.workspaceId, now))
  return usedUp ?? wake(unitOfWork, host)
}

export const wakeHostOf = async (
  unitOfWork: UnitOfWork,
  { workspaceId, hostId, now }: { workspaceId: WorkspaceId; hostId: RuntimeHostId | null; now: number },
): Promise<HostWake> => {
  const host = hostId && (await unitOfWork.runtimeHosts.find(workspaceId, hostId))
  return host ? wakeUnlessUsedUp(unitOfWork, await unitOfWork.runtimeHosts.get(workspaceId, host.id), now) : 'none'
}

const hasHoursLeft = (host: CreatedHost, usedUp: UsedUpHostSizes) => hoursUsedUpOf(host, usedUp) === undefined

export const wakeAnyCreatedHost = async (
  unitOfWork: UnitOfWork,
  { workspaceId, now }: { workspaceId: WorkspaceId; now: number },
): Promise<HostWake> => {
  const createdHosts = await unitOfWork.runtimeHosts.listCreated(workspaceId)
  if (createdHosts.some(isComingUp)) return 'starting'
  const stopped = createdHosts.filter(isWakeable)
  const [firstStopped] = stopped
  if (!firstStopped) return 'none'
  const usedUp = await unitOfWork.planLimits.usedUpHostSizes(workspaceId, now)
  const [withHoursLeft] = stopped.filter((host) => hasHoursLeft(host, usedUp))
  if (!withHoursLeft) return hoursUsedUpOf(firstStopped, usedUp) ?? 'none'
  return wakeUnlessUsedUp(unitOfWork, await unitOfWork.runtimeHosts.get(workspaceId, withHoursLeft.id), now)
}

export const wakeKeptOnCreatedHosts = (
  { transactor }: { transactor: RuntimeTransactor },
  { workspaceId, now }: { workspaceId: WorkspaceId; now: number },
) =>
  transactor.run(async (unitOfWork) => {
    const keptOn = (await unitOfWork.runtimeHosts.listCreated(workspaceId)).filter(
      (host) => isWakeable(host) && host.idleStopMinutes === null,
    )
    for (const host of keptOn)
      await wakeUnlessUsedUp(unitOfWork, await unitOfWork.runtimeHosts.get(workspaceId, host.id), now)
  })
