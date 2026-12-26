import { expect, test } from 'bun:test'
import { noLimits } from '@spyria/kernel'
import { planLimitsOf } from './limits.ts'

test('Starter caps members, tool servers, guests, custom roles, runtime hosts and the Enterprise features once billing is on', () => {
  expect(planLimitsOf('stripe', 'starter')).toEqual({
    members: 5,
    externalGuests: false,
    toolServers: 5,
    customRoles: false,
    runtimeHosts: false,
    auditExport: false,
    auditRetention: false,
    browserSiteRules: false,
  })
})

test('Team has no cap but keeps the audit export, audit retention and browser site rules for Enterprise', () => {
  expect(planLimitsOf('stripe', 'team')).toEqual({
    ...noLimits,
    auditExport: false,
    auditRetention: false,
    browserSiteRules: false,
  })
})

test.each([
  ['stripe', 'enterprise'],
  ['stripe', undefined],
  ['off', 'starter'],
  ['off', 'team'],
] as const)(
  'with billing %p, the plan %p limits nothing: Enterprise, a grandfathered workspace, or any plan with billing off',
  (billing, plan) => {
    expect(planLimitsOf(billing, plan)).toEqual(noLimits)
  },
)
