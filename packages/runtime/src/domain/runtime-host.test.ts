import { expect, test } from 'bun:test'
import { memberId } from '@spyria/kernel'
import {
  capacityOf,
  isHostStale,
  planRefusalOfPairing,
  requireRuntimeHostsOnPlan,
  signInsOf,
  withExpiredSignIn,
} from './runtime-host.ts'

const gibibyte = 1024 ** 3
const system = {
  cpus: 8,
  memoryBytes: 8 * gibibyte,
  dockerVersion: '29.0.0',
  rootless: true,
  cgroupDriver: 'systemd',
  limitsEnforced: true,
}

test('the default cap is one runtime per GB after a 2 GB reserve, at least one', () => {
  expect(capacityOf(system).cap).toBe(6)
  expect(capacityOf({ ...system, memoryBytes: 16 * gibibyte }).cap).toBe(14)
  expect(capacityOf({ ...system, memoryBytes: 2.5 * gibibyte }).cap).toBe(1)
  expect(capacityOf({ ...system, memoryBytes: gibibyte }).cap).toBe(1)
  expect(capacityOf(system)).toEqual({ ...system, cap: 6 })
})

test('an expired sign-in drops the tool until its credentials file changes or goes', () => {
  const declared = { signedIn: ['claude-code', 'codex'], credentialsChangedAt: { 'claude-code': 100, codex: 200 } }
  const expired = withExpiredSignIn({ ...capacityOf(system), ...declared }, 'claude-code')
  expect(expired).toMatchObject({ signedIn: ['codex'], expiredSignIns: { 'claude-code': 100 } })
  expect(signInsOf(declared, expired.expiredSignIns)).toEqual({
    ...declared,
    signedIn: ['codex'],
    expiredSignIns: { 'claude-code': 100 },
  })
  expect(
    signInsOf({ ...declared, credentialsChangedAt: { 'claude-code': 101, codex: 200 } }, expired.expiredSignIns),
  ).toEqual({
    signedIn: ['claude-code', 'codex'],
    credentialsChangedAt: { 'claude-code': 101, codex: 200 },
    expiredSignIns: {},
  })
  expect(
    signInsOf({ signedIn: ['codex'], credentialsChangedAt: { codex: 200 } }, expired.expiredSignIns),
  ).toMatchObject({
    expiredSignIns: {},
  })
})

test('an online host is stale once unseen for three of its declared heartbeats, thirty seconds each by default', () => {
  const minute = 60_000
  const now = 100 * minute
  const host = (
    lastSeenAt: number | null,
    heartbeatMilliseconds?: number,
    status: 'online' | 'offline' = 'online',
  ) => ({
    status,
    lastSeenAt,
    capacity: { ...capacityOf(system), ...(heartbeatMilliseconds !== undefined && { heartbeatMilliseconds }) },
  })
  expect(isHostStale(host(now - 89_000), now)).toBe(false)
  expect(isHostStale(host(now - 91_000), now)).toBe(true)
  expect(isHostStale({ ...host(now - 91_000), capacity: null }, now)).toBe(true)
  expect(isHostStale(host(now - 10 * minute, 5 * minute), now)).toBe(false)
  expect(isHostStale(host(now - 16 * minute, 5 * minute), now)).toBe(true)
  expect(isHostStale(host(now - 2 * minute, 1000), now)).toBe(true)
  expect(isHostStale(host(now - 10 * minute, undefined, 'offline'), now)).toBe(false)
  expect(isHostStale(host(null), now)).toBe(true)
})

test("a plan without runtime hosts refuses adding or pairing a workspace host, and never a member's machine", () => {
  expect(() => requireRuntimeHostsOnPlan({ runtimeHosts: false })).toThrow(
    "The free plan runs agents on members' own machines only, not on runtime hosts. An Admin can upgrade to Team to add one.",
  )
  expect(() => requireRuntimeHostsOnPlan({ runtimeHosts: true })).not.toThrow()
  expect(planRefusalOfPairing({ ownerId: null }, { runtimeHosts: false })?.code).toBe('host_not_on_plan')
  expect(planRefusalOfPairing({ ownerId: memberId('alice') }, { runtimeHosts: false })).toBeUndefined()
  expect(planRefusalOfPairing({ ownerId: null }, { runtimeHosts: true })).toBeUndefined()
})
