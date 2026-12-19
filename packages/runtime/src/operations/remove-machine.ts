import type { MachineStepDependencies, MachineStepInput } from './run-machine-step.ts'
import { machineCloudOf } from './run-machine-step.ts'

export const removeMachine = async (dependencies: MachineStepDependencies, input: MachineStepInput) => {
  const { machineCloud } = machineCloudOf(dependencies.createdHosts)
  const { workspaceId, hostId, now } = input
  const machineId = await dependencies.transactor.run(async ({ runtimeHosts }) => {
    const host = await runtimeHosts.find(workspaceId, hostId)
    return host && runtimeHosts.machineIdOf(host)
  })
  if (machineId) await machineCloud.remove(machineId)
  await dependencies.transactor.run(async ({ runtimeHosts }) => {
    const host = await runtimeHosts.get(workspaceId, hostId)
    await runtimeHosts.closePeriod(host, now)
    if ((await runtimeHosts.machineIdOf(host)) === machineId) await runtimeHosts.setMachineId(host, null)
  })
}
