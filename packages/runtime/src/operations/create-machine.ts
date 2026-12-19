import { claimUrlOf } from '../domain/claim.ts'
import { createdHostOf, machineJobTypes, machineTransitioned } from '../domain/created-host.ts'
import {
  createdHostIn,
  type MachineStepDependencies,
  type MachineStepInput,
  machineCloudOf,
  recordingFailure,
} from './run-machine-step.ts'

export const createMachine = async (dependencies: MachineStepDependencies, input: MachineStepInput) => {
  const { machineCloud, claimCodeOf, origin } = machineCloudOf(dependencies.createdHosts)
  const found = await createdHostIn(dependencies, input, 'creating')
  if (!found) return
  const { workspaceId, hostId, now } = input
  await recordingFailure(dependencies, input, 'creating', async () => {
    const claimUrl = claimUrlOf(origin, await claimCodeOf({ workspaceId, hostId }))
    const { machineId } = await machineCloud.create({ workspaceId, hostId, size: found.host.machineSize, claimUrl })
    await dependencies.transactor.run(async ({ runtimeHosts, jobs }) => {
      const host = await runtimeHosts.get(workspaceId, hostId)
      await runtimeHosts.setMachineId(host, machineId)
      if (host.removedAt !== null) return jobs.enqueue(workspaceId, machineJobTypes.remove, { hostId })
      if (host.machineState !== 'creating') return undefined
      await runtimeHosts.save(machineTransitioned(createdHostOf(host), 'running', now))
      await runtimeHosts.openPeriod(host, { id: crypto.randomUUID(), size: found.host.machineSize, startedAt: now })
    })
  })
}
