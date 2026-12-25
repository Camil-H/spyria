import type { ChatId, RuntimeHostId, RuntimeId, WorkspaceId } from '@spyria/kernel'
import { TransitionRefused } from './errors.ts'

export type RuntimeState =
  | 'creating'
  | 'installing'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'starting'
  | 'removing'
  | 'removed'
  | 'failed'
const installFailedPrefix = 'install_failed: '
export type RuntimeFailure =
  | 'no_host'
  | 'host_out_of_date'
  | 'no_capacity'
  | 'no_image'
  | 'create_failed'
  | 'start_failed'
  | 'remove_failed'
  | 'lost'
  | 'outdated'
  | `${typeof installFailedPrefix}${string}`
export const installFailureOf = (reason: string): RuntimeFailure => `${installFailedPrefix}${reason}`
export const installFailureReasonOf = (failure: string | null | undefined) =>
  failure?.startsWith(installFailedPrefix) ? failure.slice(installFailedPrefix.length) : undefined

export type Runtime = Readonly<{
  workspaceId: WorkspaceId
  id: RuntimeId
  chatId: ChatId
  hostId: RuntimeHostId | null
  state: RuntimeState
  failure: RuntimeFailure | null
  hostOnline: boolean
  image: string
  agentVersion: string | null
  agentProtocolVersion: number | null
  lastActiveAt: number
  createdAt: number
  stateChangedAt: number
}>

export type HostLoad = { hostId: RuntimeHostId; online: boolean; outOfDate: boolean; cap: number; running: number }

export const runtimeJobTypes = {
  create: 'runtime.create',
  start: 'runtime.start',
  stop: 'runtime.stop',
  remove: 'runtime.remove',
  discard: 'runtime.discard',
  sweep: 'runtime.sweep',
  warm: 'runtime.warm',
  warmUp: 'runtime.warm_up',
  warmCheck: 'runtime.warm_check',
} as const

const nextStates: Record<RuntimeState, readonly RuntimeState[]> = {
  creating: ['installing', 'running', 'removing', 'failed'],
  starting: ['installing', 'running', 'stopped', 'removing', 'failed'],
  installing: ['running', 'stopped', 'removing', 'failed'],
  running: ['stopping', 'stopped', 'removing', 'failed'],
  stopping: ['stopped', 'removing', 'failed'],
  stopped: ['starting', 'running', 'removing', 'failed'],
  removing: ['removed', 'failed'],
  failed: ['removing', 'removed', 'failed'],
  removed: [],
}
const minute = 60_000
const idleStopMilliseconds = 60 * minute
const idleRemovalMilliseconds = 7 * 24 * 60 * minute
const abandonedMilliseconds = 6 * 60 * minute
const failedRemovalRetryMilliseconds = 24 * 60 * minute
export const sweepIntervalMilliseconds = 5 * minute
const lateSweepMilliseconds = 3 * sweepIntervalMilliseconds

export type SweepWatch = Readonly<{ watchingHostsSince?: number; dueAt?: number }>

export const watchingHostsSinceOf = ({ watchingHostsSince, dueAt }: SweepWatch, now: number) =>
  watchingHostsSince === undefined || dueAt === undefined || now - dueAt > lateSweepMilliseconds
    ? now
    : watchingHostsSince

export const canTransition = (from: RuntimeState, to: RuntimeState) => nextStates[from].includes(to)

export const transitioned = (
  runtime: Runtime,
  state: RuntimeState,
  now: number,
  failure: RuntimeFailure | null = null,
): Runtime => {
  if (!canTransition(runtime.state, state)) throw new TransitionRefused(runtime.state, state)
  return { ...runtime, state, failure, stateChangedAt: now }
}

export const failedBringUpOf = (
  runtime: Runtime,
  now: number,
  failure: RuntimeFailure,
  isHostOnline = runtime.hostOnline,
) => {
  if (isHostOnline) return transitioned(runtime, 'failed', now, failure)
  const hasRun = runtime.agentProtocolVersion !== null
  return hasRun ? transitioned(runtime, 'stopped', now) : transitioned(runtime, 'failed', now, 'no_host')
}

export const ensureStepOf = (runtime: Runtime | undefined) => {
  if (
    !runtime ||
    runtime.state === 'removed' ||
    runtime.failure === 'no_host' ||
    runtime.failure === 'host_out_of_date' ||
    runtime.failure === 'no_capacity' ||
    runtime.failure === 'no_image' ||
    runtime.failure === 'outdated'
  )
    return 'place'
  if (runtime.state === 'stopped') return 'start'
  if (runtime.state === 'running') return 'touch'
  return 'none'
}

type Placement = { hostId: RuntimeHostId; failure?: undefined } | { hostId?: undefined; failure: RuntimeFailure }

export const placementOf = (hosts: readonly HostLoad[]): Placement => {
  const online = hosts.filter((host) => host.online)
  if (online.length === 0) return { failure: hosts.some((host) => host.outOfDate) ? 'host_out_of_date' : 'no_host' }
  const [leastLoaded] = online
    .filter((host) => host.running < host.cap)
    .toSorted((first, second) => first.running / first.cap - second.running / second.cap)
  return leastLoaded ? { hostId: leastLoaded.hostId } : { failure: 'no_capacity' }
}

export type IdleCutoffs = { stopBefore: number; removeBefore: number }

export const idleCutoffsAt = (now: number): IdleCutoffs => ({
  stopBefore: now - idleStopMilliseconds,
  removeBefore: now - idleRemovalMilliseconds,
})

export const idleStepOf = (runtime: Runtime, now: number) => {
  const idleMilliseconds = now - runtime.lastActiveAt
  if (runtime.state === 'running' && runtime.hostOnline && idleMilliseconds > idleStopMilliseconds) return 'stopping'
  if (runtime.failure === 'remove_failed' && now - runtime.stateChangedAt <= failedRemovalRetryMilliseconds)
    return undefined
  if ((runtime.state === 'stopped' || runtime.state === 'failed') && idleMilliseconds > idleRemovalMilliseconds)
    return 'removing'
  return undefined
}

export const abandonedBefore = (now: number) => now - abandonedMilliseconds

export const settledAbandonedOf = (runtime: Runtime, now: number) => {
  if (now - runtime.stateChangedAt <= abandonedMilliseconds) return undefined
  if (runtime.state === 'creating' || runtime.state === 'starting' || runtime.state === 'installing')
    return failedBringUpOf(runtime, now, 'start_failed')
  if (!runtime.hostOnline) return undefined
  if (runtime.state === 'stopping') return transitioned(runtime, 'stopped', now)
  if (runtime.state === 'removing') return transitioned(runtime, 'failed', now, 'remove_failed')
  return undefined
}

export const unknownRuntimeIdsOf = (runtimeIdsOnHost: readonly string[], known: readonly Runtime[]) => {
  const liveIds = new Set(known.filter((runtime) => runtime.state !== 'removed').map((runtime) => runtime.id as string))
  return runtimeIdsOnHost.filter((runtimeId) => !liveIds.has(runtimeId))
}

export const isTouchDue = (runtime: Runtime, now: number) =>
  runtime.state === 'running' && now - runtime.lastActiveAt >= minute

export const removalStepOf = (runtime: Runtime) => {
  if (!canTransition(runtime.state, 'removing')) return undefined
  return runtime.hostId === null || runtime.failure === 'lost' ? 'removed' : 'removing'
}

export const reconciledStateOf = (runtime: Runtime, status: 'running' | 'stopped' | 'missing') => {
  const observed = status === 'running' ? 'running' : 'stopped'
  return (runtime.state === 'running' || runtime.state === 'stopped') && runtime.state !== observed
    ? observed
    : undefined
}

export type RuntimeStatus =
  | 'Not started'
  | 'Starting…'
  | `Installing ${string}…`
  | 'Ready'
  | 'Sleeping'
  | 'Host offline'
  | 'Could not start'

const statusByState: Record<RuntimeState, RuntimeStatus> = {
  creating: 'Starting…',
  starting: 'Starting…',
  installing: 'Starting…',
  running: 'Ready',
  stopping: 'Sleeping',
  stopped: 'Sleeping',
  failed: 'Could not start',
  removing: 'Could not start',
  removed: 'Could not start',
}

export const isAwaitingHost = (runtime: Pick<Runtime, 'state' | 'hostOnline'>) =>
  !runtime.hostOnline && ['running', 'stopped', 'stopping', 'removing'].includes(runtime.state)

export const runtimeStatusOf = (
  runtime: Pick<Runtime, 'state' | 'hostOnline'> | undefined,
  harnessName?: string,
): RuntimeStatus => {
  if (!runtime) return 'Not started'
  if (runtime.state === 'installing' && harnessName) return `Installing ${harnessName}…`
  return isAwaitingHost(runtime) ? 'Host offline' : statusByState[runtime.state]
}

export const isRetryable = (runtime: Runtime | undefined) => runtime?.state === 'failed' || runtime?.state === 'removed'

export const locationOf = (runtime: Runtime) =>
  runtime.hostId === null
    ? undefined
    : { workspaceId: runtime.workspaceId, hostId: runtime.hostId, runtimeId: runtime.id }

export const haltStepOf = (runtime: Runtime) => {
  if (runtime.state === 'running') return 'stop'
  if (runtime.state === 'creating' || runtime.state === 'installing' || runtime.state === 'starting') return 'remove'
  return undefined
}

export const pauseStepOf = (runtime: Runtime) => {
  if (runtime.state === 'starting' || runtime.state === 'installing') return 'stopped'
  return haltStepOf(runtime)
}

export const sandboxCleanupOf = (runtime: Runtime) => {
  if (runtime.state === 'removing' || runtime.state === 'removed') return 'remove'
  if (runtime.state === 'stopping' || runtime.state === 'stopped' || runtime.state === 'failed') return 'stop'
  return undefined
}
