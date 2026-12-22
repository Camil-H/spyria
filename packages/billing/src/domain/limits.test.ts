import { expect, test } from 'bun:test'
import { noLimits, planLimitsOf } from './limits.ts'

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

test('Enterprise and a grandfathered workspace have no limit', () => {
  expect(planLimitsOf('stripe', 'enterprise')).toEqual(noLimits)
  expect(planLimitsOf('stripe', undefined)).toEqual(noLimits)
})

test('with billing off, even a plan the operator set limits nothing', () => {
  expect(planLimitsOf('off', 'starter')).toEqual(noLimits)
  expect(planLimitsOf('off', 'team')).toEqual(noLimits)
})
