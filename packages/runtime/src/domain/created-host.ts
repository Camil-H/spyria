import { CreatedHostLimitReached, MachineTransitionRefused, NotACreatedHost } from './errors.ts'
import type { MachineSize, MachineState } from './machine.ts'
import type { Runtime } from './runtime.ts'
import type { RuntimeHost } from './runtime-host.ts'

export { type CreatedHostHours, type MachineSize, type MachineState, machineSizes } from './machine.ts'

export const idleStopMinuteChoices = [30, 60, 240] as const
export const defaultIdleStopMinutes = 60

export const machineJobTypes = {
  create: 'runtime.machine_create',
  start: 'runtime.machine_start',
  stop: 'runtime.machine_stop',
  remove: 'runtime.machine_remove',
} as const

export type CreatedHost = RuntimeHost & { machineState: MachineState; machineSize: MachineSize }

const nextMachineStates: Record<MachineState, readonly MachineState[]> = {
  creating: ['running', 'failed'],
  starting: ['running', 'stopping', 'stopped', 'failed'],
  running: ['stopping', 'stopped', 'failed'],
  stopping: ['stopped', 'starting', 'running', 'failed'],
  stopped: ['starting', 'failed'],
  failed: ['creating', 'starting', 'stopping', 'stopped', 'failed'],
}
const minute = 60_000
const quietRuntimeStates = new Set<Runtime['state']>(['stopped', 'removed', 'failed'])
const maximumFailureLength = 300

export const isCreatedHost = (host: RuntimeHost): host is CreatedHost =>
  host.machineState !== null && host.machineSize !== null

export const createdHostOf = (host: RuntimeHost) => {
  if (!isCreatedHost(host)) throw new NotACreatedHost(host.id)
  return host
}

export const machineFieldsOf = (
  { size, idleStopMinutes }: { size: MachineSize; idleStopMinutes: number | null },
  now: number,
) => ({
  machineState: 'creating' as const,
  machineSize: size,
  machinePendingSize: null,
  idleStopMinutes,
  machineFailure: null,
  machineStateChangedAt: now,
})

export const machineTransitioned = (
  host: CreatedHost,
  state: MachineState,
  now: number,
  failure: string | null = null,
): CreatedHost => {
  if (!nextMachineStates[host.machineState].includes(state))
    throw new MachineTransitionRefused(host.machineState, state)
  return {
    ...host,
    machineState: state,
    machineFailure: failure === null ? null : failure.slice(0, maximumFailureLength),
    machineStateChangedAt: now,
  }
}

export const sizeAtStartOf = (host: CreatedHost) => host.machinePendingSize ?? host.machineSize

const wakeableStates = new Set<MachineState>(['stopped', 'stopping'])

export const isWakeable = (host: RuntimeHost) =>
  isCreatedHost(host) && host.removedAt === null && wakeableStates.has(host.machineState)

export const takesNewRuntimes = (host: RuntimeHost) => host.machineState === null || host.machineState === 'running'

export const assertBelowLimit = (createdHosts: readonly RuntimeHost[], limit: number) => {
  if (createdHosts.filter((host) => host.removedAt === null).length >= limit) throw new CreatedHostLimitReached(limit)
}

const lastActivityOf = (host: CreatedHost, runtimes: readonly Runtime[]) =>
  Math.max(
    host.machineStateChangedAt ?? 0,
    ...runtimes.map((runtime) => Math.max(runtime.lastActiveAt, runtime.stateChangedAt)),
  )

export const isIdleStopDue = (host: CreatedHost, runtimesOnHost: readonly Runtime[], now: number) =>
  host.removedAt === null &&
  host.machineState === 'running' &&
  host.status === 'online' &&
  host.idleStopMinutes !== null &&
  runtimesOnHost.every((runtime) => quietRuntimeStates.has(runtime.state)) &&
  now - lastActivityOf(host, runtimesOnHost) >= host.idleStopMinutes * minute

export const canRestartNow = (host: CreatedHost, runtimesOnHost: readonly Runtime[]) =>
  host.machineState === 'running' && runtimesOnHost.every((runtime) => quietRuntimeStates.has(runtime.state))

export const monthStartOf = (now: number) => {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}

const offlineGraceMilliseconds = 10 * minute
const pairingGraceMilliseconds = 20 * minute
const unpairedStatuses = new Set<RuntimeHost['status']>(['waiting', 'expired'])

export const unpairedFailure = 'The machine did not connect to Spyria: try again'

const isUnpaired = (host: RuntimeHost) => unpairedStatuses.has(host.status)

export const isRunningUnpaired = (host: CreatedHost, now: number) =>
  host.removedAt === null &&
  host.machineState === 'running' &&
  isUnpaired(host) &&
  now - (host.machineStateChangedAt ?? 0) > pairingGraceMilliseconds

const removalRetryMilliseconds = 10 * minute

export const isUnpairedRemovalDue = (host: CreatedHost, now: number) =>
  host.removedAt === null &&
  host.machineState === 'failed' &&
  host.machineFailure === unpairedFailure &&
  now - (host.machineStateChangedAt ?? 0) > removalRetryMilliseconds

export const createKeyOf = (host: CreatedHost) => `${host.id}-${host.machineStateChangedAt ?? 0}`

export const isOfflineWhileRunning = (host: CreatedHost, now: number) =>
  host.removedAt === null &&
  host.machineState === 'running' &&
  host.status === 'offline' &&
  now - Math.max(host.lastSeenAt ?? 0, host.machineStateChangedAt ?? 0) > offlineGraceMilliseconds
