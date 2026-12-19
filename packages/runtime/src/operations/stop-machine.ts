import { machineJobTypes, machineTransitioned } from '../domain/created-host.ts'
import {
  createdHostIn,
  type MachineStepDependencies,
  type MachineStepInput,
  machineCloudOf,
  recordingFailure,
  untilState,
  whenStill,
} from './run-machine-step.ts'

export const stopMachine = async (
  dependencies: MachineStepDependencies,
  input: MachineStepInput & { thenStart: boolean },
) => {
  const { machineCloud, pollMilliseconds } = machineCloudOf(dependencies.createdHosts)
  const found = await createdHostIn(dependencies, input, 'stopping')
  if (!found) return
  const { machineId } = found
  await recordingFailure(dependencies, input, 'stopping', async () => {
    if (machineId) {
      await machineCloud.stop(machineId)
      await untilState(machineCloud, machineId, 'stopped', pollMilliseconds)
    }
    await whenStill(dependencies.transactor, input, 'stopping', async ({ runtimeHosts, jobs }, current) => {
      await runtimeHosts.closePeriod(current, input.now)
      const stopped = machineTransitioned(current, 'stopped', input.now)
      const isRestarted = input.thenStart && current.removedAt === null
      await runtimeHosts.save(isRestarted ? machineTransitioned(stopped, 'starting', input.now) : stopped)
      if (isRestarted) await jobs.enqueue(input.workspaceId, machineJobTypes.start, { hostId: input.hostId })
    })
  })
}
