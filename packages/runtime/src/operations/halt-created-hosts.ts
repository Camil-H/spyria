import type { WorkspaceId } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { isCreatedHost, machineReconcileJobType, wanting } from '../domain/created-host.ts'
import { retireHost } from './remove-runtime-host.ts'

export const stopCreatedHosts = ({ transactor }: { transactor: RuntimeTransactor }, workspaceId: WorkspaceId) =>
  transactor.run(async ({ runtimeHosts, jobs }) => {
    for (const host of (await runtimeHosts.listCreated(workspaceId)).filter(isCreatedHost))
      if (host.removedAt === null && host.machineDesiredState !== 'absent') {
        await runtimeHosts.save(wanting(host, 'stopped'))
        await jobs.enqueue(workspaceId, machineReconcileJobType, { hostId: host.id })
      }
  })

export const removeCreatedHosts = (
  { transactor }: { transactor: RuntimeTransactor },
  workspaceId: WorkspaceId,
  now: number,
) =>
  transactor.run(async (unitOfWork) => {
    for (const host of (await unitOfWork.runtimeHosts.listCreated(workspaceId)).filter(isCreatedHost))
      if (host.removedAt === null) await retireHost(unitOfWork, host, now)
  })
