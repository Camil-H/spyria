import {
  CreatedHostLimitReached,
  NotACreatedHost,
  RuntimeHoursUsedUp,
  TrialRuntimeHoursUsedUp,
  UnpaidRuntimeHoursUsedUp,
} from './errors.ts'
import type { MachineDesiredState, MachinePowerState, MachineSize, MachineState } from './machine.ts'
import type { Runtime } from './runtime.ts'
import type { RuntimeHost } from './runtime-host.ts'

export {
  type CreatedHostHours,
  type MachineDesiredState,
  type MachinePowerState,
  type MachineSize,
  type MachineState,
  machineSizes,
} from './machine.ts'

export const idleStopMinuteChoices = [30, 60, 240] as const
export const defaultIdleStopMinutes = 60

export const machineReconcileJobType = 'runtime.machine_reconcile'
export const unpairedFailure = 'The machine did not connect to Spyria: try again'

export type CreatedHost = RuntimeHost & {
  machineState: MachineState
  machineSize: MachineSize
  machineDesiredState: MachineDesiredState
}

const minute = 60_000
const quietRuntimeStates = new Set<Runtime['state']>(['stopped', 'removed', 'failed'])
const maximumFailureLength = 300

export const isCreatedHost = (host: RuntimeHost): host is CreatedHost =>
  host.machineState !== null && host.machineSize !== null && host.machineDesiredState !== null

export const createdHostOf = (host: RuntimeHost) => {
  if (!isCreatedHost(host)) throw new NotACreatedHost(host.id)
  return host
}

export const machineFieldsOf = (
  { size, idleStopMinutes }: { size: MachineSize; idleStopMinutes: number | null },
  now: number,
) => ({
  machineState: 'creating' as const,
  machineDesiredState: 'running' as const,
  machineSize: size,
  machinePendingSize: null,
  idleStopMinutes,
  machineFailure: null,
  machineStateChangedAt: now,
})

export const withMachineState = <Host extends CreatedHost>(
  host: Host,
  state: MachineState,
  now: number,
  failure: string | null = null,
): Host => ({
  ...host,
  machineState: state,
  machineFailure: failure === null ? null : failure.slice(0, maximumFailureLength),
  machineStateChangedAt: host.machineState === state ? host.machineStateChangedAt : now,
})

export const wanting = <Host extends CreatedHost>(host: Host, desired: MachineDesiredState): Host => ({
  ...host,
  machineDesiredState: desired,
})

export type MachineStep =
  | { action: 'create' }
  | { action: 'start' }
  | { action: 'stop' }
  | { action: 'remove' }
  | { action: 'restarted' }
  | { action: 'wait' }
  | { action: 'settle'; state: 'running' | 'stopped' | 'gone' }

const wantsNoMachine = (host: CreatedHost) => host.removedAt !== null || host.machineDesiredState === 'absent'

export const nextMachineStep = (host: CreatedHost, power: MachinePowerState): MachineStep => {
  if (wantsNoMachine(host)) return power === 'missing' ? { action: 'settle', state: 'gone' } : { action: 'remove' }
  if (power === 'changing') return { action: 'wait' }
  if (host.machineDesiredState === 'running') {
    if (power === 'missing') return { action: 'create' }
    return power === 'running' ? { action: 'settle', state: 'running' } : { action: 'start' }
  }
  if (power === 'running' || power === 'poweredOff') return { action: 'stop' }
  return host.machineDesiredState === 'restarted' ? { action: 'restarted' } : { action: 'settle', state: 'stopped' }
}

const transitionalStates: Partial<Record<MachineStep['action'], MachineState>> = {
  create: 'creating',
  start: 'starting',
  stop: 'stopping',
}

export const stateBefore = (step: MachineStep) => transitionalStates[step.action]

export const settled = (host: CreatedHost, state: 'running' | 'stopped' | 'gone', now: number): CreatedHost => {
  if (state !== 'gone') return withMachineState(host, state, now)
  if (host.removedAt !== null) return withMachineState(host, 'stopped', now)
  return wanting(withMachineState(host, 'failed', now, unpairedFailure), 'stopped')
}

export const isRemovalPending = (host: CreatedHost) =>
  host.machineDesiredState === 'absent' && !(host.removedAt !== null && host.machineState === 'stopped')

const isSettled = (host: CreatedHost) => {
  if (host.machineDesiredState === 'absent') return !isRemovalPending(host)
  if (host.machineState === 'failed') return true
  return host.machineState === host.machineDesiredState
}

const reconcileRetryMilliseconds = 10 * minute

export const isReconcileDue = (host: CreatedHost, now: number) =>
  !isSettled(host) && now - (host.machineStateChangedAt ?? 0) > reconcileRetryMilliseconds

export const sizeAtStartOf = (host: CreatedHost) => host.machinePendingSize ?? host.machineSize

export const startedAt = (host: CreatedHost, size: MachineSize): CreatedHost => ({
  ...host,
  machineSize: size,
  machinePendingSize: host.machinePendingSize === size ? null : host.machinePendingSize,
})

const isGoingUp = (host: CreatedHost) =>
  (host.machineDesiredState === 'running' || host.machineDesiredState === 'restarted') &&
  host.machineState !== 'running' &&
  host.machineState !== 'failed'

export const isComingUp = (host: RuntimeHost) => isCreatedHost(host) && host.removedAt === null && isGoingUp(host)

export const isWakeable = (host: RuntimeHost): host is CreatedHost =>
  isCreatedHost(host) &&
  host.removedAt === null &&
  host.machineDesiredState === 'stopped' &&
  host.machineState !== 'failed'

export const takesNewRuntimes = (host: RuntimeHost) =>
  host.machineState === null || (host.machineState === 'running' && host.machineDesiredState === 'running')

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
  host.machineDesiredState === 'running' &&
  host.status === 'online' &&
  host.idleStopMinutes !== null &&
  runtimesOnHost.every((runtime) => quietRuntimeStates.has(runtime.state)) &&
  now - lastActivityOf(host, runtimesOnHost) >= host.idleStopMinutes * minute

export const canRestartNow = (host: CreatedHost, runtimesOnHost: readonly Runtime[]) =>
  host.machineState === 'running' &&
  host.machineDesiredState === 'running' &&
  runtimesOnHost.every((runtime) => quietRuntimeStates.has(runtime.state))

export const monthStartOf = (now: number) => {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}

const offlineGraceMilliseconds = 10 * minute
const offlineStopMilliseconds = 120 * minute
const pairingGraceMilliseconds = 20 * minute
const unpairedStatuses = new Set<RuntimeHost['status']>(['waiting', 'expired'])

export const isRunningUnpaired = (host: CreatedHost, now: number) =>
  host.removedAt === null &&
  host.machineState === 'running' &&
  host.machineDesiredState === 'running' &&
  unpairedStatuses.has(host.status) &&
  now - (host.machineStateChangedAt ?? 0) > pairingGraceMilliseconds

export const createKeyOf = (host: CreatedHost) => `${host.id}-${host.machineStateChangedAt ?? 0}`

const offlineFor = (host: CreatedHost, now: number) =>
  now - Math.max(host.lastSeenAt ?? 0, host.machineStateChangedAt ?? 0)

export const isOfflineWhileRunning = (host: CreatedHost, now: number) =>
  host.removedAt === null &&
  host.machineState === 'running' &&
  host.machineDesiredState === 'running' &&
  host.status === 'offline' &&
  offlineFor(host, now) > offlineGraceMilliseconds

export const isOfflineLongEnoughToStop = (host: CreatedHost, now: number, watchingHostsSince: number) =>
  isOfflineWhileRunning(host, now) &&
  now - watchingHostsSince > offlineStopMilliseconds &&
  offlineFor(host, now) > offlineStopMilliseconds

export type HoursUsedUpReason = 'limit' | 'trial' | 'unpaid'
export type UsedUpHostSizes = Readonly<{ sizes: readonly MachineSize[]; reason: HoursUsedUpReason }>
export type HostWake = 'none' | 'starting' | 'hours_used_up' | 'trial_hours_used_up' | 'unpaid_hours_used_up'

const hostWakeOf: Record<HoursUsedUpReason, HostWake> = {
  limit: 'hours_used_up',
  trial: 'trial_hours_used_up',
  unpaid: 'unpaid_hours_used_up',
}

const hoursUsedUpRefusalOf: Record<HoursUsedUpReason, () => Error> = {
  limit: () => new RuntimeHoursUsedUp(),
  trial: () => new TrialRuntimeHoursUsedUp(),
  unpaid: () => new UnpaidRuntimeHoursUsedUp(),
}

export const hoursUsedUpOf = (host: CreatedHost, usedUp: UsedUpHostSizes): HostWake | undefined => {
  if (!usedUp.sizes.includes(sizeAtStartOf(host))) return undefined
  return hostWakeOf[usedUp.reason]
}

export const isWantedRunning = (host: CreatedHost) => host.removedAt === null && host.machineDesiredState === 'running'

export const isRunningOnUsedUpHours = (host: CreatedHost, usedUp: UsedUpHostSizes) =>
  isWantedRunning(host) && usedUp.sizes.includes(host.machineSize)

export const requireHoursLeft = (size: MachineSize, usedUp: UsedUpHostSizes) => {
  if (!usedUp.sizes.includes(size)) return
  throw hoursUsedUpRefusalOf[usedUp.reason]()
}
