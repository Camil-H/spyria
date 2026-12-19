import type { WorkspaceId } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { isCreatedHost, machineJobTypes, machineTransitioned } from '../domain/created-host.ts'
import { retireHost } from './remove-runtime-host.ts'

const workspaceClosed = 'The workspace was closed'
const stoppableStates = new Set(['creating', 'starting', 'running', 'failed'])

export const stopCreatedHosts = (
  { transactor }: { transactor: RuntimeTransactor },
  workspaceId: WorkspaceId,
  now: number,
) =>
  transactor.run(async ({ runtimeHosts, jobs }) => {
    for (const host of (await runtimeHosts.listCreated(workspaceId)).filter(isCreatedHost))
      if (stoppableStates.has(host.machineState)) {
        await runtimeHosts.save(
          host.machineState === 'creating'
            ? machineTransitioned(host, 'failed', now, workspaceClosed)
            : machineTransitioned(host, 'stopping', now),
        )
        await jobs.enqueue(workspaceId, machineJobTypes.stop, { hostId: host.id })
      }
  })

export const removeCreatedHosts = (
  { transactor }: { transactor: RuntimeTransactor },
  workspaceId: WorkspaceId,
  now: number,
) =>
  transactor.run(async (unitOfWork) => {
    for (const host of (await unitOfWork.runtimeHosts.listCreated(workspaceId)).filter(isCreatedHost)) {
      await retireHost(unitOfWork, { ...host, deleteRuntimesOnRemoval: true }, now)
      await unitOfWork.jobs.enqueue(workspaceId, machineJobTypes.remove, { hostId: host.id })
    }
  })
