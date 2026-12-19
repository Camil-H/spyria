import { machineTransitioned, sizeAtStartOf } from '../domain/created-host.ts'
import { MachineRefused } from '../domain/errors.ts'
import {
  createdHostIn,
  type MachineStepDependencies,
  type MachineStepInput,
  machineCloudOf,
  recordingFailure,
  untilState,
  whenStill,
} from './run-machine-step.ts'

const settledStates = ['stopped', 'running', 'missing'] as const
const machineGone = 'The machine of this host no longer exists: remove the host and create another'

export const startMachine = async (dependencies: MachineStepDependencies, input: MachineStepInput) => {
  const { machineCloud, pollMilliseconds } = machineCloudOf(dependencies.createdHosts)
  const found = await createdHostIn(dependencies, input, 'starting')
  if (!found) return
  const { host, machineId } = found
  const size = sizeAtStartOf(host)
  await recordingFailure(dependencies, input, 'starting', async () => {
    if (!machineId) throw new MachineRefused(machineGone)
    const settled = await untilState(machineCloud, machineId, settledStates, pollMilliseconds)
    if (settled === 'missing') throw new MachineRefused(machineGone)
    if (settled === 'running') {
      await machineCloud.stop(machineId)
      await untilState(machineCloud, machineId, 'stopped', pollMilliseconds)
    }
    if (size !== host.machineSize) await machineCloud.resize(machineId, size)
    await machineCloud.start(machineId)
    await whenStill(dependencies.transactor, input, 'starting', async ({ runtimeHosts }, current) => {
      await runtimeHosts.save({
        ...machineTransitioned(current, 'running', input.now),
        machineSize: size,
        machinePendingSize: null,
      })
      await runtimeHosts.closePeriod(current, input.now)
      await runtimeHosts.openPeriod(current, { id: crypto.randomUUID(), size, startedAt: input.now })
    })
  })
}
