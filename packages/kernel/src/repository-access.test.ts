import { expect, test } from 'bun:test'
import {
  isRepositoryRestrictions,
  mayRoleUseRepository,
  repositoryRestrictionsFrom,
  repositoryRestrictionsWith,
} from './repository-access.ts'
import { externalGuestRoleId } from './workspace-access.ts'

test('every role may use every repository until a role is refused one', () => {
  expect(mayRoleUseRepository(null, 'member', 'acme/app')).toBe(true)
  const restrictions = { 'acme/app': ['guest'] }
  expect(mayRoleUseRepository(restrictions, 'guest', 'acme/app')).toBe(false)
  expect(mayRoleUseRepository(restrictions, 'member', 'acme/app')).toBe(true)
  expect(mayRoleUseRepository(restrictions, 'guest', 'acme/api')).toBe(true)
})

test('refusing and allowing a role changes only that role on the given repositories', () => {
  const refused = repositoryRestrictionsWith(
    { 'acme/app': ['guest'] },
    { roleId: 'member', repositories: ['acme/app', 'acme/api'], isAllowed: false },
  )
  expect(refused).toEqual({ 'acme/app': ['guest', 'member'], 'acme/api': ['member'] })
  expect(
    repositoryRestrictionsWith(refused, { roleId: 'member', repositories: ['acme/app'], isAllowed: false }),
  ).toEqual(refused)
  expect(
    repositoryRestrictionsWith(refused, { roleId: 'member', repositories: ['acme/app', 'acme/api'], isAllowed: true }),
  ).toEqual({ 'acme/app': ['guest'] })
})

test('a repository named like a property every object has is restricted by its own entry only', () => {
  expect(mayRoleUseRepository({}, 'member', 'constructor')).toBe(true)
  expect(repositoryRestrictionsWith({}, { roleId: 'member', repositories: ['toString'], isAllowed: true })).toEqual({})
})

test('stored restrictions read back as they are, and anything else reads as no restriction', () => {
  expect(repositoryRestrictionsFrom({ 'acme/app': ['guest'] })).toEqual({ 'acme/app': ['guest'] })
  expect(repositoryRestrictionsFrom(null)).toEqual({})
  expect(isRepositoryRestrictions({ 'acme/app': 'guest' })).toBe(false)
  expect(isRepositoryRestrictions({ 'acme/app': [1] })).toBe(false)
  expect(isRepositoryRestrictions([['guest']])).toBe(false)
})

test('a repository is restricted whatever the case of its name, as GitHub matches names', () => {
  const restrictions = repositoryRestrictionsWith(null, {
    roleId: 'guest',
    repositories: ['Acme/App'],
    isAllowed: false,
  })
  expect(restrictions).toEqual({ 'acme/app': ['guest'] })
  expect(mayRoleUseRepository(restrictions, 'guest', 'ACME/app')).toBe(false)
  expect(
    repositoryRestrictionsWith(restrictions, { roleId: 'guest', repositories: ['acme/APP'], isAllowed: true }),
  ).toEqual({})
})

test('an external guest may use no repository until one is granted to them', () => {
  expect(mayRoleUseRepository(null, externalGuestRoleId, 'acme/app')).toBe(false)
  const granted = repositoryRestrictionsWith(
    { 'acme/app': ['member'] },
    { roleId: externalGuestRoleId, repositories: ['Acme/App', 'acme/api'], isAllowed: true },
  )
  expect(granted).toEqual({ 'acme/app': ['member', externalGuestRoleId], 'acme/api': [externalGuestRoleId] })
  expect(mayRoleUseRepository(granted, externalGuestRoleId, 'acme/app')).toBe(true)
  expect(mayRoleUseRepository(granted, 'member', 'acme/app')).toBe(false)
  expect(mayRoleUseRepository(granted, 'member', 'acme/api')).toBe(true)
  expect(
    repositoryRestrictionsWith(granted, {
      roleId: externalGuestRoleId,
      repositories: ['acme/app', 'acme/api'],
      isAllowed: false,
    }),
  ).toEqual({ 'acme/app': ['member'] })
})
