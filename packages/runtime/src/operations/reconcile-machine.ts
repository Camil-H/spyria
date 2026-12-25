import { log, type RuntimeHostId, type WorkspaceId } from '@spyria/kernel'
import type { CreatedHostSettings, MachineCloud, MachinePowerState } from '../contracts/machine-cloud.ts'
import type { RuntimeTransactor, UnitOfWork } from '../contracts/transactor.ts'
import { claimUrlOf, installHostClaimLifetimeMilliseconds } from '../domain/claim.ts'
import {
  type CreatedHost,
  createKeyOf,
  isCreatedHost,
  type MachineStep,
  nextMachineStep,
  settled,
  sizeAtStartOf,
  startedAt,
  stateBefore,
  wanting,
  withMachineState,
} from '../domain/created-host.ts'
import { CreatedHostsOff, MachineRefused, MachineStillChanging } from '../domain/errors.ts'
import { reconcileLater } from './reconcile-later.ts'

type Dependencies = { transactor: RuntimeTransactor; createdHosts?: CreatedHostSettings }
type Input = { workspaceId: WorkspaceId; hostId: RuntimeHostId; pass: number; now: number; isLastAttempt: boolean }

const defaultPollMilliseconds = 5000
const maximumPasses = 300
const unansweredFailure = 'The cloud did not answer'

const machineCloudOf = (createdHosts: CreatedHostSettings | undefined) => {
  if (!createdHosts?.machineCloud) throw new CreatedHostsOff()
  return { ...createdHosts, machineCloud: createdHosts.machineCloud }
}

const createdHostIn = async ({ runtimeHosts }: UnitOfWork, { workspaceId, hostId }: Input) => {
  const host = await runtimeHosts.find(workspaceId, hostId)
  return host && isCreatedHost(host) ? await runtimeHosts.get(workspaceId, hostId) : undefined
}

const isSameStep = (left: MachineStep, right: MachineStep) => left.action === right.action

const claimedStep = (transactor: RuntimeTransactor, input: Input, power: MachinePowerState) =>
  transactor.run(async (unitOfWork) => {
    const found = await createdHostIn(unitOfWork, input)
    if (!found || !isCreatedHost(found)) return undefined
    const step = nextMachineStep(found, power)
    const before = stateBefore(step)
    if (!before || found.machineState === before) return { host: found, step }
    const host =
      step.action === 'create'
        ? {
            ...withMachineState(found, before, input.now),
            status: 'waiting' as const,
            claimExpiresAt: input.now + installHostClaimLifetimeMilliseconds,
          }
        : withMachineState(found, before, input.now)
    await unitOfWork.runtimeHosts.save(host)
    if (step.action === 'create') await unitOfWork.runtimeHosts.setSecretHash(host, 'token', null)
    return { host, step }
  })

const recordSettled = (transactor: RuntimeTransactor, input: Input, power: MachinePowerState, step: MachineStep) =>
  transactor.run(async (unitOfWork) => {
    const { runtimeHosts } = unitOfWork
    const found = await createdHostIn(unitOfWork, input)
    if (!found || !isCreatedHost(found)) return true
    const current = nextMachineStep(found, power)
    if (!isSameStep(current, step) || current.action !== 'settle') return false
    if (current.state === 'running')
      await runtimeHosts.openPeriod(found, { id: crypto.randomUUID(), size: found.machineSize, startedAt: input.now })
    else await runtimeHosts.closePeriod(found, input.now)
    await runtimeHosts.save(settled(found, current.state, input.now))
    return true
  })

const recordRestarted = (transactor: RuntimeTransactor, input: Input) =>
  transactor.run(async ({ runtimeHosts }) => {
    const found = await runtimeHosts.get(input.workspaceId, input.hostId)
    if (isCreatedHost(found) && found.machineDesiredState === 'restarted') {
      await runtimeHosts.closePeriod(found, input.now)
      await runtimeHosts.save(wanting(found, 'running'))
    }
  })

const startedAtSize = async (
  { transactor, machineCloud }: { transactor: RuntimeTransactor; machineCloud: MachineCloud },
  input: Input,
  host: CreatedHost,
) => {
  const size = sizeAtStartOf(host)
  if (size !== host.machineSize) await machineCloud.resize(host.id, size)
  await machineCloud.start(host.id)
  await transactor.run(async ({ runtimeHosts }) => {
    const found = await runtimeHosts.get(input.workspaceId, input.hostId)
    if (isCreatedHost(found)) await runtimeHosts.save(startedAt(found, size))
  })
}

const stepOnce = async (dependencies: Dependencies, input: Input) => {
  const { machineCloud, claimCodeOf, origin } = machineCloudOf(dependencies.createdHosts)
  const { transactor } = dependencies
  const power = await machineCloud.stateOf(input.hostId)
  const claimed = await claimedStep(transactor, input, power)
  if (!claimed) return true
  const { host, step } = claimed
  if (step.action === 'settle' && step.state === 'gone') await machineCloud.remove(host.id)
  if (step.action === 'settle') return recordSettled(transactor, input, power, step)
  if (step.action === 'restarted') await recordRestarted(transactor, input)
  if (step.action === 'stop') await machineCloud.stop(host.id)
  if (step.action === 'remove') await machineCloud.remove(host.id)
  if (step.action === 'start') await startedAtSize({ transactor, machineCloud }, input, host)
  if (step.action === 'create') {
    const claimUrl = claimUrlOf(origin, await claimCodeOf({ workspaceId: host.workspaceId, hostId: host.id }))
    await machineCloud.create({
      workspaceId: host.workspaceId,
      hostId: host.id,
      size: host.machineSize,
      claimUrl,
      createKey: createKeyOf(host),
    })
  }
  return false
}

const stepOrPassLater = async (dependencies: Dependencies, input: Input) => {
  if (await stepOnce(dependencies, input)) return
  const pass = input.pass + 1
  if (pass >= maximumPasses) throw new MachineStillChanging()
  await dependencies.transactor.run(({ jobs }) =>
    reconcileLater(
      jobs,
      { workspaceId: input.workspaceId, id: input.hostId },
      {
        bringsQueuedForward: false,
        pass,
        delayMilliseconds: dependencies.createdHosts?.pollMilliseconds ?? defaultPollMilliseconds,
      },
    ),
  )
}

const failureOf = (error: unknown) =>
  error instanceof MachineRefused || error instanceof MachineStillChanging ? error.message : unansweredFailure

const recordFailure = (transactor: RuntimeTransactor, input: Input, error: unknown) =>
  transactor.run(async (unitOfWork) => {
    const { runtimeHosts } = unitOfWork
    const found = await createdHostIn(unitOfWork, input)
    if (!found || !isCreatedHost(found)) return false
    await runtimeHosts.closePeriod(found, input.now)
    await runtimeHosts.save(withMachineState(found, 'failed', input.now, failureOf(error)))
    return found.removedAt === null
  })

export const reconcileMachine = async (dependencies: Dependencies, input: Input) => {
  try {
    await stepOrPassLater(dependencies, input)
  } catch (error) {
    if (!input.isLastAttempt && !(error instanceof MachineStillChanging)) throw error
    log.error({
      event: 'runtime.machine_failed',
      body: 'A created host could not reach the state Spyria wants',
      attributes: { 'workspace.id': input.workspaceId, 'runtime_host.id': input.hostId },
      error,
    })
    if (!(await recordFailure(dependencies.transactor, input, error))) throw error
  }
}
