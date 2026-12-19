import { log, type RuntimeHostId, type WorkspaceId } from '@spyria/kernel'
import type { CreatedHostSettings, MachineCloud, MachinePowerState } from '../contracts/machine-cloud.ts'
import type { RuntimeTransactor, UnitOfWork } from '../contracts/transactor.ts'
import { type CreatedHost, isCreatedHost, type MachineState, machineTransitioned } from '../domain/created-host.ts'
import { CreatedHostsOff, MachineRefused, MachineStillChanging } from '../domain/errors.ts'

export type MachineStepDependencies = { transactor: RuntimeTransactor; createdHosts?: CreatedHostSettings }
export type MachineStepInput = {
  workspaceId: WorkspaceId
  hostId: RuntimeHostId
  now: number
  isLastAttempt: boolean
}

const defaultPollMilliseconds = 5000
const maximumPolls = 48
const unansweredFailure = 'The cloud did not answer'

export const machineCloudOf = (createdHosts: CreatedHostSettings | undefined) => {
  if (!createdHosts?.machineCloud) throw new CreatedHostsOff()
  return { ...createdHosts, machineCloud: createdHosts.machineCloud }
}

export const createdHostIn = async (
  { transactor }: MachineStepDependencies,
  { workspaceId, hostId }: MachineStepInput,
  expectedState: MachineState,
) =>
  transactor.run(async ({ runtimeHosts }) => {
    const host = await runtimeHosts.find(workspaceId, hostId)
    if (!host || !isCreatedHost(host) || host.machineState !== expectedState) return undefined
    return { host, machineId: await runtimeHosts.machineIdOf(host) }
  })

export const whenStill = (
  transactor: RuntimeTransactor,
  { workspaceId, hostId }: MachineStepInput,
  expectedState: MachineState,
  work: (unitOfWork: UnitOfWork, host: CreatedHost) => Promise<unknown>,
) =>
  transactor.run(async (unitOfWork) => {
    const host = await unitOfWork.runtimeHosts.get(workspaceId, hostId)
    if (isCreatedHost(host) && host.machineState === expectedState) await work(unitOfWork, host)
  })

export const untilState = async (
  machineCloud: MachineCloud,
  machineId: string,
  wanted: MachinePowerState | readonly MachinePowerState[],
  pollMilliseconds = defaultPollMilliseconds,
) => {
  const wantedStates: readonly MachinePowerState[] = typeof wanted === 'string' ? [wanted] : wanted
  for (let poll = 0; poll < maximumPolls; poll += 1) {
    const state = await machineCloud.stateOf(machineId)
    if (wantedStates.includes(state)) return state
    await Bun.sleep(pollMilliseconds)
  }
  throw new MachineStillChanging(wantedStates.join(' or '))
}

export const recordingFailure = async (
  { transactor }: MachineStepDependencies,
  input: MachineStepInput,
  expectedState: MachineState,
  step: () => Promise<unknown>,
) => {
  try {
    await step()
  } catch (error) {
    if (!input.isLastAttempt) throw error
    const failure =
      error instanceof MachineRefused || error instanceof MachineStillChanging ? error.message : unansweredFailure
    await whenStill(transactor, input, expectedState, (unitOfWork, host) =>
      unitOfWork.runtimeHosts.save(machineTransitioned(host, 'failed', input.now, failure)),
    )
    log.error({
      event: 'runtime.machine_failed',
      body: 'A created host could not change state',
      attributes: {
        'workspace.id': input.workspaceId,
        'runtime_host.id': input.hostId,
        'machine.state': expectedState,
      },
      error,
    })
  }
}
