import { log, type WorkspaceId } from '@spyria/kernel'
import type { CreatedHostSettings } from '../contracts/machine-cloud.ts'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import {
  type CreatedHost,
  isCreatedHost,
  isIdleStopDue,
  isOfflineWhileRunning,
  isRunningUnpaired,
  isUnpairedRemovalDue,
  machineJobTypes,
  machineTransitioned,
  unpairedFailure,
} from '../domain/created-host.ts'

type Dependencies = { transactor: RuntimeTransactor; createdHosts?: CreatedHostSettings }
type Input = { workspaceId: WorkspaceId; now: number }

const machineGone = 'The machine of this host no longer exists: remove the host and create another'

const stopIfIdle = ({ transactor }: Dependencies, { workspaceId, now }: Input, listed: CreatedHost) =>
  transactor.run(async ({ runtimeHosts, runtimes, jobs }) => {
    const host = await runtimeHosts.get(workspaceId, listed.id)
    if (!isCreatedHost(host) || !isIdleStopDue(host, await runtimes.lockOnHost(workspaceId, host.id), now)) return
    await runtimeHosts.save(machineTransitioned(host, 'stopping', now))
    await jobs.enqueue(workspaceId, machineJobTypes.stop, { hostId: host.id })
  })

const recordStoppedOutsideSpyria = async (
  { transactor, createdHosts }: Dependencies,
  { workspaceId, now }: Input,
  listed: CreatedHost,
) => {
  const machineCloud = createdHosts?.machineCloud
  const machineId = await transactor.run(({ runtimeHosts }) => runtimeHosts.machineIdOf(listed))
  if (!machineCloud || !machineId) return
  const state = await machineCloud.stateOf(machineId).catch((error: unknown) => {
    log.warn({
      event: 'runtime.machine_state_unknown',
      body: 'The cloud did not say whether an offline created host still runs',
      attributes: { 'workspace.id': workspaceId, 'runtime_host.id': listed.id },
      error,
    })
    return undefined
  })
  if (state !== 'stopped' && state !== 'missing') return
  await transactor.run(async ({ runtimeHosts }) => {
    const host = await runtimeHosts.get(workspaceId, listed.id)
    if (!isCreatedHost(host) || !isOfflineWhileRunning(host, now)) return
    await runtimeHosts.closePeriod(host, now)
    await runtimeHosts.save(
      state === 'stopped'
        ? machineTransitioned(host, 'stopped', now)
        : machineTransitioned(host, 'failed', now, machineGone),
    )
  })
}

const deleteIfUnpaired = ({ transactor }: Dependencies, { workspaceId, now }: Input, listed: CreatedHost) =>
  transactor.run(async ({ runtimeHosts, jobs }) => {
    const host = await runtimeHosts.get(workspaceId, listed.id)
    if (!isCreatedHost(host) || !isRunningUnpaired(host, now)) return
    await runtimeHosts.closePeriod(host, now)
    await runtimeHosts.save(machineTransitioned(host, 'failed', now, unpairedFailure))
    await jobs.enqueue(workspaceId, machineJobTypes.remove, { hostId: host.id })
  })

const retryUnpairedRemoval = ({ transactor }: Dependencies, { workspaceId, now }: Input, listed: CreatedHost) =>
  transactor.run(async ({ runtimeHosts, jobs }) => {
    const host = await runtimeHosts.get(workspaceId, listed.id)
    if (!isCreatedHost(host) || !isUnpairedRemovalDue(host, now) || !(await runtimeHosts.machineIdOf(host))) return
    await runtimeHosts.save(machineTransitioned(host, 'failed', now, unpairedFailure))
    await jobs.enqueue(workspaceId, machineJobTypes.remove, { hostId: host.id })
  })

export const settleCreatedHosts = async (dependencies: Dependencies, input: Input) => {
  const createdHosts = await dependencies.transactor.run(({ runtimeHosts }) =>
    runtimeHosts.listCreated(input.workspaceId),
  )
  for (const host of createdHosts.filter(isCreatedHost)) {
    await stopIfIdle(dependencies, input, host)
    if (isRunningUnpaired(host, input.now)) await deleteIfUnpaired(dependencies, input, host)
    if (isUnpairedRemovalDue(host, input.now)) await retryUnpairedRemoval(dependencies, input, host)
    if (isOfflineWhileRunning(host, input.now)) await recordStoppedOutsideSpyria(dependencies, input, host)
  }
}
