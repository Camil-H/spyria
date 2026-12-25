import { expect, test } from 'bun:test'
import { chatId, memberId, runtimeHostId, runtimeId, workspaceId } from '@spyria/kernel'
import {
  assertBelowLimit,
  type CreatedHost,
  canRestartNow,
  createKeyOf,
  hoursUsedUpOf,
  isComingUp,
  isIdleStopDue,
  isOfflineLongEnoughToStop,
  isOfflineWhileRunning,
  isReconcileDue,
  isRemovalPending,
  isRunningOnUsedUpHours,
  isRunningUnpaired,
  isWakeable,
  machineFieldsOf,
  monthStartOf,
  nextMachineStep,
  requireHoursLeft,
  settled,
  sizeAtStartOf,
  startedAt,
  takesNewRuntimes,
  unpairedFailure,
  withMachineState,
} from './created-host.ts'
import type { Runtime } from './runtime.ts'
import { waitingHostOf } from './runtime-host.ts'

const minute = 60_000
const now = Date.UTC(2026, 11, 19, 12)
const host: CreatedHost = {
  ...waitingHostOf({
    workspaceId: workspaceId('workspace'),
    id: runtimeHostId('host'),
    name: 'Team host',
    claimExpiresAt: null,
    createdBy: memberId('admin'),
    ownerId: null,
    createdAt: now - 600 * minute,
  }),
  ...machineFieldsOf({ size: 'small', idleStopMinutes: 60 }, now - 600 * minute),
  status: 'online',
  machineState: 'running',
  machineDesiredState: 'running',
}
const runtimeOn = (state: Runtime['state'], lastActiveAt: number): Runtime => ({
  workspaceId: host.workspaceId,
  id: runtimeId('runtime'),
  chatId: chatId('chat'),
  hostId: host.id,
  state,
  failure: null,
  hostOnline: true,
  image: 'image',
  agentVersion: null,
  agentProtocolVersion: null,
  lastActiveAt,
  createdAt: lastActiveAt,
  stateChangedAt: lastActiveAt,
})
test('a new created host is wanted running and creating, at the size and idle stop chosen', () => {
  expect(machineFieldsOf({ size: 'medium', idleStopMinutes: null }, now)).toEqual({
    machineState: 'creating',
    machineDesiredState: 'running',
    machineSize: 'medium',
    machinePendingSize: null,
    idleStopMinutes: null,
    machineFailure: null,
    machineStateChangedAt: now,
  })
})

test('a state change dates the change only when the state differs, and a failure keeps the cloud’s reason, cut short', () => {
  expect(withMachineState(host, 'stopping', now)).toMatchObject({
    machineState: 'stopping',
    machineStateChangedAt: now,
  })
  expect(withMachineState(host, 'running', now).machineStateChangedAt).toBe(host.machineStateChangedAt)
  const failed = withMachineState(host, 'failed', now, 'x'.repeat(500))
  expect(failed.machineFailure).toHaveLength(300)
  expect(withMachineState(failed, 'starting', now).machineFailure).toBeNull()
})

test('the next step takes the machine the cloud reports one step towards the state Spyria wants', () => {
  const wanted = (machineDesiredState: CreatedHost['machineDesiredState']) => ({ ...host, machineDesiredState })
  expect(nextMachineStep(wanted('running'), 'missing')).toEqual({ action: 'create' })
  expect(nextMachineStep(wanted('running'), 'stopped')).toEqual({ action: 'start' })
  expect(nextMachineStep(wanted('running'), 'running')).toEqual({ action: 'settle', state: 'running' })
  expect(nextMachineStep(wanted('running'), 'changing')).toEqual({ action: 'wait' })
  expect(nextMachineStep(wanted('running'), 'poweredOff')).toEqual({ action: 'start' })
  expect(nextMachineStep(wanted('stopped'), 'poweredOff')).toEqual({ action: 'stop' })
  expect(nextMachineStep(wanted('restarted'), 'poweredOff')).toEqual({ action: 'stop' })
  expect(nextMachineStep(wanted('absent'), 'poweredOff')).toEqual({ action: 'remove' })
  expect(nextMachineStep(wanted('stopped'), 'running')).toEqual({ action: 'stop' })
  expect(nextMachineStep(wanted('stopped'), 'stopped')).toEqual({ action: 'settle', state: 'stopped' })
  expect(nextMachineStep(wanted('stopped'), 'missing')).toEqual({ action: 'settle', state: 'stopped' })
  expect(nextMachineStep(wanted('stopped'), 'changing')).toEqual({ action: 'wait' })
  expect(nextMachineStep(wanted('restarted'), 'running')).toEqual({ action: 'stop' })
  expect(nextMachineStep(wanted('restarted'), 'stopped')).toEqual({ action: 'restarted' })
  expect(nextMachineStep(wanted('absent'), 'running')).toEqual({ action: 'remove' })
  expect(nextMachineStep(wanted('absent'), 'changing')).toEqual({ action: 'remove' })
  expect(nextMachineStep(wanted('absent'), 'missing')).toEqual({ action: 'settle', state: 'gone' })
  expect(nextMachineStep({ ...host, removedAt: now }, 'stopped')).toEqual({ action: 'remove' })
})

test('a machine gone for a removed host settles the host, and one that never paired leaves the host failed to try again', () => {
  const removed = { ...withMachineState(host, 'stopping', now), machineDesiredState: 'absent' as const, removedAt: now }
  expect(isRemovalPending(removed)).toBe(true)
  expect(isRemovalPending(settled(removed, 'gone', now))).toBe(false)
  const unpaired = {
    ...withMachineState(host, 'failed', now, unpairedFailure),
    machineDesiredState: 'absent' as const,
  }
  expect(isRemovalPending(unpaired)).toBe(true)
  expect(settled(unpaired, 'gone', now)).toMatchObject({
    machineState: 'failed',
    machineFailure: unpairedFailure,
    machineDesiredState: 'stopped',
  })
})

test('the sweep reconciles a host left away from the state Spyria wants for ten minutes, and never a settled one', () => {
  const stale = now - 11 * minute
  expect(isReconcileDue({ ...host, machineStateChangedAt: stale }, now)).toBe(false)
  expect(isReconcileDue({ ...host, machineState: 'starting', machineStateChangedAt: stale }, now)).toBe(true)
  expect(isReconcileDue({ ...host, machineState: 'starting', machineStateChangedAt: now - 9 * minute }, now)).toBe(
    false,
  )
  expect(isReconcileDue({ ...host, machineState: 'failed', machineStateChangedAt: stale }, now)).toBe(false)
  expect(
    isReconcileDue(
      { ...host, machineState: 'failed', machineDesiredState: 'absent', machineStateChangedAt: stale },
      now,
    ),
  ).toBe(true)
  expect(
    isReconcileDue(
      {
        ...host,
        machineState: 'stopped',
        machineDesiredState: 'absent',
        removedAt: stale,
        machineStateChangedAt: stale,
      },
      now,
    ),
  ).toBe(false)
})

test('a running host stops once no chat has run on it for its idle time; never while a chat runs, offline or kept on', () => {
  expect(isIdleStopDue(host, [], now)).toBe(true)
  expect(isIdleStopDue(host, [runtimeOn('stopped', now - 61 * minute)], now)).toBe(true)
  expect(isIdleStopDue(host, [runtimeOn('stopped', now - 59 * minute)], now)).toBe(false)
  expect(isIdleStopDue(host, [runtimeOn('running', now - 600 * minute)], now)).toBe(false)
  expect(isIdleStopDue(host, [runtimeOn('starting', now - 600 * minute)], now)).toBe(false)
  expect(isIdleStopDue({ ...host, machineStateChangedAt: now - 10 * minute }, [], now)).toBe(false)
  expect(isIdleStopDue({ ...host, idleStopMinutes: null }, [], now)).toBe(false)
  expect(isIdleStopDue({ ...host, status: 'offline' }, [], now)).toBe(false)
  expect(isIdleStopDue({ ...host, machineState: 'starting' }, [], now)).toBe(false)
  expect(isIdleStopDue({ ...host, machineDesiredState: 'stopped' }, [], now)).toBe(false)
  expect(isIdleStopDue({ ...host, removedAt: now }, [], now)).toBe(false)
})

test('a host wanted stopped is woken, one wanted running is already coming up, and a restart waits until no chat runs', () => {
  const stopping = { ...host, machineState: 'stopping' as const, machineDesiredState: 'stopped' as const }
  expect(isWakeable(stopping)).toBe(true)
  expect(isWakeable({ ...stopping, machineState: 'stopped' })).toBe(true)
  expect(isWakeable({ ...stopping, machineState: 'failed' })).toBe(false)
  expect(isWakeable({ ...stopping, removedAt: now })).toBe(false)
  expect(isWakeable(host)).toBe(false)
  expect(isWakeable({ ...host, machineState: null, machineSize: null, machineDesiredState: null })).toBe(false)
  expect(isComingUp({ ...host, machineState: 'stopping' })).toBe(true)
  expect(isComingUp({ ...host, machineState: 'creating', machineDesiredState: 'restarted' })).toBe(true)
  expect(isComingUp(host)).toBe(false)
  expect(isComingUp({ ...host, machineState: 'failed' })).toBe(false)
  expect(canRestartNow(host, [runtimeOn('stopped', now)])).toBe(true)
  expect(canRestartNow(host, [runtimeOn('running', now)])).toBe(false)
  expect(canRestartNow({ ...host, machineState: 'stopped' }, [])).toBe(false)
})

test('a created host takes new runtimes only while it runs and is wanted running, and a host added by command always does', () => {
  expect(takesNewRuntimes(host)).toBe(true)
  for (const machineState of ['creating', 'starting', 'stopping', 'stopped', 'failed'] as const)
    expect(takesNewRuntimes({ ...host, machineState })).toBe(false)
  for (const machineDesiredState of ['stopped', 'restarted', 'absent'] as const)
    expect(takesNewRuntimes({ ...host, machineDesiredState })).toBe(false)
  expect(takesNewRuntimes({ ...host, machineState: null, machineSize: null, machineDesiredState: null })).toBe(true)
})

test('a running host that has not paired twenty minutes after it started is caught; a paired one or a recent one is not', () => {
  const unpaired = { ...host, status: 'waiting' as const, machineStateChangedAt: now - 21 * minute }
  expect(isRunningUnpaired(unpaired, now)).toBe(true)
  expect(isRunningUnpaired({ ...unpaired, status: 'expired' }, now)).toBe(true)
  expect(isRunningUnpaired({ ...unpaired, machineStateChangedAt: now - 19 * minute }, now)).toBe(false)
  expect(isRunningUnpaired({ ...unpaired, status: 'offline' }, now)).toBe(false)
  expect(isRunningUnpaired({ ...unpaired, machineState: 'stopped' }, now)).toBe(false)
})

test('a create is keyed by the host and the time it began, so its retries match and a Try again does not', () => {
  const creating = { ...host, machineState: 'creating' as const, machineStateChangedAt: now }
  expect(createKeyOf(creating)).toBe(createKeyOf({ ...creating }))
  expect(createKeyOf({ ...creating, machineStateChangedAt: now + minute })).not.toBe(createKeyOf(creating))
  expect(createKeyOf(creating).length).toBeLessThanOrEqual(64)
})

test('a size changed while the host runs applies at its next start', () => {
  expect(sizeAtStartOf(host)).toBe('small')
  expect(sizeAtStartOf({ ...host, machinePendingSize: 'large' })).toBe('large')
})

test('a workspace creates hosts up to the limit, counting only those not removed', () => {
  expect(() => assertBelowLimit([host], 1)).toThrow('This workspace already has the host Spyria can create for it')
  expect(() => assertBelowLimit([host, host], 2)).toThrow('This workspace already has 2 created hosts')
  expect(() => assertBelowLimit([{ ...host, removedAt: now }], 1)).not.toThrow()
})

test('a running host offline for more than ten minutes is checked with the cloud', () => {
  const offline = {
    ...host,
    status: 'offline' as const,
    lastSeenAt: now - 11 * minute,
    machineStateChangedAt: now - 11 * minute,
  }
  expect(isOfflineWhileRunning(offline, now)).toBe(true)
  expect(isOfflineWhileRunning({ ...offline, lastSeenAt: now - 5 * minute }, now)).toBe(false)
  expect(isOfflineWhileRunning({ ...offline, machineState: 'stopped' }, now)).toBe(false)
})

test('a running host offline for more than thirty minutes, while this server has watched hosts for as long, is stopped, whatever its idle stop', () => {
  const offline = {
    ...host,
    status: 'offline' as const,
    idleStopMinutes: null,
    lastSeenAt: now - 31 * minute,
    machineStateChangedAt: now - 120 * minute,
  }
  const watchingHostsSince = now - 600 * minute
  expect(isOfflineLongEnoughToStop(offline, now, watchingHostsSince)).toBe(true)
  expect(isOfflineLongEnoughToStop({ ...offline, lastSeenAt: now - 29 * minute }, now, watchingHostsSince)).toBe(false)
  expect(isOfflineLongEnoughToStop({ ...offline, status: 'online' }, now, watchingHostsSince)).toBe(false)
  expect(isOfflineLongEnoughToStop({ ...offline, machineDesiredState: 'stopped' }, now, watchingHostsSince)).toBe(false)
  expect(isOfflineLongEnoughToStop(offline, now, now - 29 * minute)).toBe(false)
})

test('machine hours count from the first of the month, in UTC', () => {
  expect(monthStartOf(now)).toBe(Date.UTC(2026, 11, 1))
  expect(monthStartOf(Date.UTC(2027, 0, 1))).toBe(Date.UTC(2027, 0, 1))
})

test('a host whose size used up its hours is not woken and says whether the trial or the limit ran out, at the size it starts at', () => {
  const stopped = { ...host, machineState: 'stopped', machineDesiredState: 'stopped' } as const
  expect(hoursUsedUpOf(stopped, { sizes: ['medium'], reason: 'limit' })).toBeUndefined()
  expect(hoursUsedUpOf(stopped, { sizes: ['small'], reason: 'limit' })).toBe('hours_used_up')
  expect(hoursUsedUpOf(stopped, { sizes: ['small'], reason: 'trial' })).toBe('trial_hours_used_up')
  expect(
    hoursUsedUpOf({ ...stopped, machinePendingSize: 'medium' }, { sizes: ['small'], reason: 'limit' }),
  ).toBeUndefined()
  expect(() => requireHoursLeft('small', { sizes: ['small'], reason: 'limit' })).toThrow(
    "This workspace used this month's hours of this host size and its limit on extra hours: an Admin can raise the limit in Workspace settings › Plan and billing",
  )
  expect(() => requireHoursLeft('large', { sizes: ['large'], reason: 'trial' })).toThrow(
    'This workspace used the hours of this host size included in its Team trial: more come with the first paid month',
  )
  expect(hoursUsedUpOf(stopped, { sizes: ['small'], reason: 'unpaid' })).toBe('unpaid_hours_used_up')
  expect(() => requireHoursLeft('small', { sizes: ['small'], reason: 'unpaid' })).toThrow(
    "This workspace used this month's hours of this host size, and its extra hours are paused until the last invoice of extra hours is paid: an Admin can pay it from Workspace settings › Plan and billing",
  )
  expect(() => requireHoursLeft('large', { sizes: ['small'], reason: 'trial' })).not.toThrow()
})

test('a running host of a size that used up its hours stops, as when its idle time runs out, even while a chat runs on it', () => {
  expect(isRunningOnUsedUpHours(host, { sizes: ['small'], reason: 'limit' })).toBe(true)
  expect(isRunningOnUsedUpHours(host, { sizes: ['large'], reason: 'limit' })).toBe(false)
  expect(
    isRunningOnUsedUpHours({ ...host, machineDesiredState: 'stopped' }, { sizes: ['small'], reason: 'limit' }),
  ).toBe(false)
  expect(isRunningOnUsedUpHours({ ...host, removedAt: now }, { sizes: ['small'], reason: 'limit' })).toBe(false)
})

test('a started machine takes the size it started at, and keeps a new size chosen while it was starting for its next start', () => {
  expect(startedAt({ ...host, machinePendingSize: 'large' }, 'large')).toMatchObject({
    machineSize: 'large',
    machinePendingSize: null,
  })
  expect(startedAt({ ...host, machinePendingSize: 'medium' }, 'large')).toMatchObject({
    machineSize: 'large',
    machinePendingSize: 'medium',
  })
  expect(startedAt(host, 'small')).toMatchObject({ machineSize: 'small', machinePendingSize: null })
})
