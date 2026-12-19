import { claimUrlOf } from '../domain/claim.ts'
import { createdHostOf, createKeyOf, machineJobTypes, machineTransitioned } from '../domain/created-host.ts'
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
    const { machineId } = await machineCloud.create({
      workspaceId,
      hostId,
      size: found.host.machineSize,
      claimUrl,
      createKey: createKeyOf(found.host),
    })
    await dependencies.transactor.run(async ({ runtimeHosts, jobs }) => {
      const host = await runtimeHosts.get(workspaceId, hostId)
      await runtimeHosts.setMachineId(host, machineId)
      if (host.removedAt !== null) return jobs.enqueue(workspaceId, machineJobTypes.remove, { hostId })
      const created = createdHostOf(host)
      if (created.machineState === 'failed') {
        await runtimeHosts.save(machineTransitioned(created, 'stopping', now))
        return jobs.enqueue(workspaceId, machineJobTypes.stop, { hostId })
      }
      if (created.machineState !== 'creating') return undefined
      await runtimeHosts.save(machineTransitioned(created, 'running', now))
      await runtimeHosts.openPeriod(host, { id: crypto.randomUUID(), size: found.host.machineSize, startedAt: now })
    })
  })
}
