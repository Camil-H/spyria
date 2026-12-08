import { expect, test } from 'bun:test'
import { externalGuestRoleId, MemberNotFound, memberId, workspaceId } from '@spyria/kernel'
import {
  AccessEndForExternalGuestsOnly,
  AdminOnly,
  ExternalGuestProjects,
  ExternalGuestRoleChange,
  LastAdmin,
  OwnMembership,
} from './errors.ts'
import {
  isActive,
  type Member,
  organizesProjects,
  requireActiveMember,
  requireAdmin,
  requireAnotherAdmin,
  requireAnotherMember,
  requireExternalGuest,
  requireProjectOrganizer,
  requireSameSideOfTheWorkspace,
} from './member.ts'

const alice: Member = {
  workspaceId: workspaceId('acme'),
  id: memberId('alice'),
  role: 'admin',
  removedAt: null,
  accessExpiresAt: null,
}
const bob: Member = { ...alice, id: memberId('bob'), role: 'member' }

test('a removed or missing member is not active', () => {
  expect(isActive(alice)).toBe(true)
  expect(isActive({ ...alice, removedAt: 1 })).toBe(false)
  expect(isActive(undefined)).toBe(false)
  expect(requireActiveMember(bob, bob.id)).toBe(bob)
  expect(() => requireActiveMember({ ...bob, removedAt: 1 }, bob.id)).toThrow(MemberNotFound)
})

test('the last active admin can be neither demoted nor removed, any other member can', () => {
  expect(() => requireAnotherAdmin(alice, [alice.id])).toThrow(LastAdmin)
  expect(() => requireAnotherAdmin(alice, [])).toThrow(LastAdmin)
  expect(() => requireAnotherAdmin(alice, [alice.id, memberId('lee')])).not.toThrow()
  expect(() => requireAnotherAdmin(bob, [alice.id])).not.toThrow()
})

test('nobody changes or removes their own membership', () => {
  expect(() => requireAnotherMember(alice.id, alice.id)).toThrow(OwnMembership)
  expect(() => requireAnotherMember(bob.id, alice.id)).not.toThrow()
})

test('only an active Admin passes the Admin check', () => {
  expect(requireAdmin(alice)).toBe(alice)
  expect(() => requireAdmin(bob)).toThrow(AdminOnly)
  expect(() => requireAdmin({ ...alice, removedAt: 1 })).toThrow(AdminOnly)
  expect(() => requireAdmin(undefined)).toThrow(AdminOnly)
})

test('a role change never turns a member into an external guest, nor an external guest into a member', () => {
  const guest: Member = { ...bob, role: externalGuestRoleId }
  expect(() => requireSameSideOfTheWorkspace(bob, externalGuestRoleId)).toThrow(ExternalGuestRoleChange)
  expect(() => requireSameSideOfTheWorkspace(guest, 'member')).toThrow(ExternalGuestRoleChange)
  expect(() => requireSameSideOfTheWorkspace(bob, 'admin')).not.toThrow()
  expect(() => requireSameSideOfTheWorkspace(guest, externalGuestRoleId)).not.toThrow()
})

test('only an external guest has an end to their access', () => {
  const guest: Member = { ...bob, role: externalGuestRoleId }
  expect(requireExternalGuest(guest)).toBe(guest)
  expect(() => requireExternalGuest(bob)).toThrow(AccessEndForExternalGuestsOnly)
})

test('an active member organizes projects, an external guest does not', () => {
  expect(requireProjectOrganizer(bob, bob.id)).toBe(bob)
  expect(
    [bob, { ...bob, role: externalGuestRoleId }, { ...bob, removedAt: 1 }, undefined].map(organizesProjects),
  ).toEqual([true, false, false, false])
  expect(() => requireProjectOrganizer({ ...bob, role: externalGuestRoleId }, bob.id)).toThrow(ExternalGuestProjects)
  expect(() => requireProjectOrganizer({ ...bob, removedAt: 1 }, bob.id)).toThrow(MemberNotFound)
})
