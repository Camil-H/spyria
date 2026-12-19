import { expect, test } from 'bun:test'
import { chatId, memberId, runtimeHostId, runtimeId, workspaceId } from '@spyria/kernel'
import {
  assertBelowLimit,
  type CreatedHost,
  canRestartNow,
  createKeyOf,
  isIdleStopDue,
  isOfflineWhileRunning,
  isRunningUnpaired,
  isUnpairedRemovalDue,
  isWakeable,
  machineFieldsOf,
  machineTransitioned,
  monthStartOf,
  sizeAtStartOf,
  takesNewRuntimes,
  unpairedFailure,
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

test('a new created host is creating, at the size and idle stop chosen', () => {
  expect(machineFieldsOf({ size: 'medium', idleStopMinutes: null }, now)).toEqual({
    machineState: 'creating',
    machineSize: 'medium',
    machinePendingSize: null,
    idleStopMinutes: null,
    machineFailure: null,
    machineStateChangedAt: now,
  })
})

test('a created host moves only along its lifecycle, and a failure keeps the cloud’s reason, cut short', () => {
  expect(machineTransitioned(host, 'stopping', now)).toMatchObject({
    machineState: 'stopping',
    machineStateChangedAt: now,
  })
  expect(() => machineTransitioned(host, 'creating', now)).toThrow('A created host cannot go from running to creating')
  expect(() => machineTransitioned({ ...host, machineState: 'stopped' }, 'stopping', now)).toThrow()
  const failed = machineTransitioned(host, 'failed', now, 'x'.repeat(500))
  expect(failed.machineFailure).toHaveLength(300)
  expect(machineTransitioned(failed, 'starting', now).machineFailure).toBeNull()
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
  expect(isIdleStopDue({ ...host, removedAt: now }, [], now)).toBe(false)
})

test('a stopped or stopping created host is woken, and a restart waits until no chat runs', () => {
  expect(isWakeable({ ...host, machineState: 'stopped' })).toBe(true)
  expect(isWakeable({ ...host, machineState: 'stopping' })).toBe(true)
  expect(machineTransitioned({ ...host, machineState: 'stopping' }, 'starting', now).machineState).toBe('starting')
  expect(isWakeable(host)).toBe(false)
  expect(isWakeable({ ...host, machineState: 'stopped', removedAt: now })).toBe(false)
  expect(isWakeable({ ...host, machineState: null, machineSize: null })).toBe(false)
  expect(canRestartNow(host, [runtimeOn('stopped', now)])).toBe(true)
  expect(canRestartNow(host, [runtimeOn('running', now)])).toBe(false)
  expect(canRestartNow({ ...host, machineState: 'stopped' }, [])).toBe(false)
})

test('a created host takes new runtimes only while it runs, and a host added by command always does', () => {
  expect(takesNewRuntimes(host)).toBe(true)
  for (const machineState of ['creating', 'starting', 'stopping', 'stopped', 'failed'] as const)
    expect(takesNewRuntimes({ ...host, machineState })).toBe(false)
  expect(takesNewRuntimes({ ...host, machineState: null, machineSize: null })).toBe(true)
})

test('a running host that has not paired twenty minutes after it started is caught; a paired one or a recent one is not', () => {
  const unpaired = { ...host, status: 'waiting' as const, machineStateChangedAt: now - 21 * minute }
  expect(isRunningUnpaired(unpaired, now)).toBe(true)
  expect(isRunningUnpaired({ ...unpaired, status: 'expired' }, now)).toBe(true)
  expect(isRunningUnpaired({ ...unpaired, machineStateChangedAt: now - 19 * minute }, now)).toBe(false)
  expect(isRunningUnpaired({ ...unpaired, status: 'offline' }, now)).toBe(false)
  expect(isRunningUnpaired({ ...unpaired, machineState: 'stopped' }, now)).toBe(false)
})

test('a machine that never paired is deleted again every ten minutes until it is gone', () => {
  const failed = {
    ...host,
    machineState: 'failed' as const,
    machineFailure: unpairedFailure,
    machineStateChangedAt: now - 11 * minute,
  }
  expect(isUnpairedRemovalDue(failed, now)).toBe(true)
  expect(isUnpairedRemovalDue({ ...failed, machineStateChangedAt: now - 9 * minute }, now)).toBe(false)
  expect(isUnpairedRemovalDue({ ...failed, machineFailure: 'EC2 refused' }, now)).toBe(false)
  expect(isUnpairedRemovalDue({ ...failed, removedAt: now }, now)).toBe(false)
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

test('machine hours count from the first of the month, in UTC', () => {
  expect(monthStartOf(now)).toBe(Date.UTC(2026, 11, 1))
  expect(monthStartOf(Date.UTC(2027, 0, 1))).toBe(Date.UTC(2027, 0, 1))
})
