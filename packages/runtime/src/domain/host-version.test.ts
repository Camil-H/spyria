import { expect, test } from 'bun:test'
import { minimumHostProtocol, selfUpdateProtocol } from '@spyria/kernel'
import {
  canUpdateFromSpyria,
  helloOutcomeOf,
  hostUpdateOf,
  isHostOutOfDate,
  runtimeHostsStatusOf,
  updateMessageOf,
} from './host-version.ts'

test('a host below the minimum protocol is out of date, one at or above it is not, and no version counts as protocol 0', () => {
  expect(isHostOutOfDate(0)).toBe(true)
  expect(isHostOutOfDate(minimumHostProtocol - 1)).toBe(true)
  expect(isHostOutOfDate(minimumHostProtocol)).toBe(false)
  expect(isHostOutOfDate(minimumHostProtocol + 5)).toBe(false)
})

test('a host that never paired shows no update; a paired one below the minimum needs it, with or without a version; an accepted one on another release has one available', () => {
  expect(hostUpdateOf({ status: 'waiting', hostVersion: null, protocolVersion: 0 }, '1.2.0')).toBeUndefined()
  expect(hostUpdateOf({ status: 'expired', hostVersion: null, protocolVersion: 0 }, '1.2.0')).toBeUndefined()
  expect(hostUpdateOf({ status: 'offline', hostVersion: null, protocolVersion: 0 }, '1.2.0')).toBe('needed')
  expect(hostUpdateOf({ status: 'offline', hostVersion: '1.0.0', protocolVersion: 0 }, '1.2.0')).toBe('needed')
  expect(hostUpdateOf({ status: 'online', hostVersion: '1.1.0', protocolVersion: minimumHostProtocol }, '1.2.0')).toBe(
    'available',
  )
  expect(
    hostUpdateOf({ status: 'online', hostVersion: '1.2.0', protocolVersion: minimumHostProtocol }, '1.2.0'),
  ).toBeUndefined()
})

test('only an online host on the self-update protocol or later updates from Spyria', () => {
  expect(canUpdateFromSpyria({ status: 'online', protocolVersion: selfUpdateProtocol })).toBe(true)
  expect(canUpdateFromSpyria({ status: 'online', protocolVersion: selfUpdateProtocol + 1 })).toBe(true)
  expect(canUpdateFromSpyria({ status: 'online', protocolVersion: selfUpdateProtocol - 1 })).toBe(false)
  expect(canUpdateFromSpyria({ status: 'offline', protocolVersion: selfUpdateProtocol })).toBe(false)
  expect(canUpdateFromSpyria({ status: 'waiting', protocolVersion: selfUpdateProtocol })).toBe(false)
  expect(canUpdateFromSpyria({ status: 'expired', protocolVersion: selfUpdateProtocol })).toBe(false)
})

test('a host below the minimum protocol stays connected to be updated when it speaks the self-update protocol, and is refused otherwise', () => {
  const minimum = selfUpdateProtocol + 1
  expect(helloOutcomeOf(minimum, minimum)).toBe('accepted')
  expect(helloOutcomeOf(selfUpdateProtocol, minimum)).toBe('awaits_update')
  expect(helloOutcomeOf(selfUpdateProtocol - 1, minimum)).toBe('refused')
  expect(helloOutcomeOf(0)).toBe('refused')
  expect(helloOutcomeOf(minimumHostProtocol)).toBe('accepted')
})

test('the update dialog says a needed update is done from Spyria when the host can take it now, from here once back online when it speaks the self-update protocol, by the command otherwise; an available one names both versions', () => {
  const tooOld = { hostVersion: '1.0.0', protocolVersion: selfUpdateProtocol }
  expect(updateMessageOf({ ...tooOld, status: 'online' }, 'needed', '1.2.0')).toBe(
    'This host is too old for this Spyria and takes no work until it is updated. Updating keeps its sign-ins and token.',
  )
  expect(updateMessageOf({ ...tooOld, status: 'offline' }, 'needed', '1.2.0')).toBe(
    'This host is too old for this Spyria and takes no work until it is updated. Update it from here once it is back online, or run this on that machine; its sign-ins and token are kept:',
  )
  for (const status of ['online', 'offline'] as const)
    expect(updateMessageOf({ ...tooOld, status, protocolVersion: selfUpdateProtocol - 1 }, 'needed', '1.2.0')).toBe(
      'This host is too old for this Spyria and is refused until it is updated. Run this on that machine; its sign-ins and token are kept:',
    )
  const current = { hostVersion: '1.1.0', protocolVersion: selfUpdateProtocol }
  expect(updateMessageOf({ ...current, status: 'online' }, 'available', '1.2.0')).toBe(
    'This host runs 1.1.0 and Spyria is 1.2.0. Updating keeps its sign-ins and token.',
  )
  for (const host of [
    { ...current, status: 'offline' as const },
    { ...current, status: 'online' as const, protocolVersion: selfUpdateProtocol - 1 },
  ])
    expect(updateMessageOf(host, 'available', '1.2.0')).toBe(
      'This host runs 1.1.0 and Spyria is 1.2.0. To update it, run this on that machine; its sign-ins and token are kept:',
    )
})

test('the Runtimes card counts hosts and asks for attention when one is not connected or is online but too old to take work', () => {
  const current = minimumHostProtocol
  const tooOld = minimumHostProtocol - 1
  expect(runtimeHostsStatusOf([])).toEqual({ label: '0 runtime hosts', tone: 'off' })
  expect(runtimeHostsStatusOf([{ status: 'online', protocolVersion: current }])).toEqual({
    label: '1 runtime host',
    tone: 'ok',
  })
  expect(
    runtimeHostsStatusOf([
      { status: 'online', protocolVersion: current },
      { status: 'online', protocolVersion: tooOld },
    ]),
  ).toEqual({ label: '2 runtime hosts · 1 needs an update', tone: 'attention' })
  expect(
    runtimeHostsStatusOf([
      { status: 'online', protocolVersion: tooOld },
      { status: 'online', protocolVersion: tooOld },
      { status: 'offline', protocolVersion: tooOld },
      { status: 'waiting', protocolVersion: 0 },
    ]),
  ).toEqual({ label: '4 runtime hosts · 2 not connected · 2 need an update', tone: 'attention' })
})
