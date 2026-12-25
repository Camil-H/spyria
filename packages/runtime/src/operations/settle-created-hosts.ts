import { log, type WorkspaceId } from '@spyria/kernel'
import type { CreatedHostSettings } from '../contracts/machine-cloud.ts'
import type { RuntimeTransactor, UnitOfWork } from '../contracts/transactor.ts'
import {
  type CreatedHost,
  isCreatedHost,
  isIdleStopDue,
  isOfflineLongEnoughToStop,
  isOfflineWhileRunning,
  isReconcileDue,
  isRunningOnUsedUpHours,
  isRunningUnpaired,
  isWantedRunning,
  unpairedFailure,
  wanting,
  withMachineState,
} from '../domain/created-host.ts'
import { reconcileLater } from './reconcile-later.ts'

type Dependencies = { transactor: RuntimeTransactor; createdHosts?: CreatedHostSettings }
type Input = { workspaceId: WorkspaceId; now: number; watchingHostsSince: number }

const reconciledWhen = (
  { transactor }: Dependencies,
  { workspaceId }: Input,
  listed: CreatedHost,
  change: (host: CreatedHost, unitOfWork: UnitOfWork) => Promise<CreatedHost | undefined>,
) =>
  transactor.run(async (unitOfWork) => {
    const host = await unitOfWork.runtimeHosts.get(workspaceId, listed.id)
    const changed = isCreatedHost(host) ? await change(host, unitOfWork) : undefined
    if (!changed) return
    const isNewIntent = changed !== host
    if (isNewIntent) await unitOfWork.runtimeHosts.save(changed)
    await reconcileLater(unitOfWork.jobs, host, { bringsQueuedForward: isNewIntent })
  })

const stopIfIdle = (dependencies: Dependencies, input: Input, listed: CreatedHost) =>
  reconciledWhen(dependencies, input, listed, async (host, { runtimes }) =>
    isIdleStopDue(host, await runtimes.lockOnHost(input.workspaceId, host.id), input.now)
      ? wanting(host, 'stopped')
      : undefined,
  )

const stopIfHoursUsedUp = (dependencies: Dependencies, input: Input, listed: CreatedHost) =>
  reconciledWhen(dependencies, input, listed, async (host, { planLimits }) =>
    isRunningOnUsedUpHours(host, await planLimits.usedUpHostSizes(input.workspaceId, input.now))
      ? wanting(host, 'stopped')
      : undefined,
  )

const deleteIfUnpaired = (dependencies: Dependencies, input: Input, listed: CreatedHost) =>
  reconciledWhen(dependencies, input, listed, async (host) =>
    isRunningUnpaired(host, input.now)
      ? withMachineState(wanting(host, 'absent'), 'failed', input.now, unpairedFailure)
      : undefined,
  )

const reconcileIfDue = (dependencies: Dependencies, input: Input, listed: CreatedHost) =>
  reconciledWhen(dependencies, input, listed, async (host) => (isReconcileDue(host, input.now) ? host : undefined))

const settleOfflineMachine = async (dependencies: Dependencies, input: Input, listed: CreatedHost) => {
  const machineCloud = dependencies.createdHosts?.machineCloud
  if (!machineCloud) return
  const power = await machineCloud.stateOf(listed.id).catch((error: unknown) => {
    log.warn({
      event: 'runtime.machine_state_unknown',
      body: 'The cloud did not say whether an offline created host still runs',
      attributes: { 'workspace.id': input.workspaceId, 'runtime_host.id': listed.id },
      error,
    })
    return undefined
  })
  if (power === 'changing' || power === undefined) return
  await reconciledWhen(dependencies, input, listed, async (host) => {
    if (!isOfflineWhileRunning(host, input.now)) return undefined
    if (power === 'missing') return host
    if (power === 'running' && !isOfflineLongEnoughToStop(host, input.now, input.watchingHostsSince)) return undefined
    return wanting(host, 'stopped')
  })
}

export const settleCreatedHosts = async (dependencies: Dependencies, input: Input) => {
  const createdHosts = await dependencies.transactor.run(({ runtimeHosts }) =>
    runtimeHosts.listCreated(input.workspaceId),
  )
  for (const host of createdHosts.filter(isCreatedHost)) {
    if (isIdleStopDue(host, [], input.now)) await stopIfIdle(dependencies, input, host)
    if (isWantedRunning(host)) await stopIfHoursUsedUp(dependencies, input, host)
    if (isRunningUnpaired(host, input.now)) await deleteIfUnpaired(dependencies, input, host)
    if (isOfflineWhileRunning(host, input.now)) await settleOfflineMachine(dependencies, input, host)
    if (isReconcileDue(host, input.now)) await reconcileIfDue(dependencies, input, host)
  }
}
