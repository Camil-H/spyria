import { expect, test } from 'bun:test'
import type { RuntimeHostRow } from '@spyria/db'
import { hostStatusOf, statusLabelOf } from './RuntimeHostsSection.tsx'

const hostWith = (overrides: Partial<RuntimeHostRow>) =>
  ({ status: 'offline', claimExpiresAt: null, capacity: null, ...overrides }) as RuntimeHostRow

test('a host connected only to receive its update shows so, and a disconnected one shows Offline', () => {
  const capacity = { awaitsUpdate: true } as RuntimeHostRow['capacity']
  expect(hostStatusOf(hostWith({ capacity }))).toBe('awaits_update')
  expect(statusLabelOf(hostWith({ capacity }))).toBe('Connected, needs its update')
  expect(statusLabelOf(hostWith({}))).toBe('Offline')
  expect(
    statusLabelOf(hostWith({ capacity: { ...capacity, awaitsUpdate: false } as RuntimeHostRow['capacity'] })),
  ).toBe('Offline')
  expect(statusLabelOf(hostWith({ status: 'online', capacity }))).toBe('Online')
})
