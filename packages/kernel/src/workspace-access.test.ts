import { expect, test } from 'bun:test'
import { memberId } from './ids.ts'
import {
  builtInWorkspaceRoles,
  canGrantWorkspaceRole,
  hasAccessAt,
  holdsEveryWorkspacePermission,
  MissingWorkspacePermission,
  requireWorkspacePermission,
  workspacePermissions,
} from './workspace-access.ts'

test('Admin holds every workspace permission, Member and External guest none', () => {
  expect(builtInWorkspaceRoles).toEqual([
    { id: 'admin', name: 'Admin', permissions: workspacePermissions },
    { id: 'member', name: 'Member', permissions: [] },
    { id: 'external-guest', name: 'External guest', permissions: [] },
  ])
})

test('a role is grantable only when the granter holds all its permissions', () => {
  expect(canGrantWorkspaceRole(['costs.view', 'budgets.manage'], { permissions: ['costs.view'] })).toBe(true)
  expect(canGrantWorkspaceRole(['costs.view'], { permissions: ['costs.view', 'budgets.manage'] })).toBe(false)
  expect(canGrantWorkspaceRole([], { permissions: [] })).toBe(true)
})

test('requireWorkspacePermission returns the permissions or names the missing one in plain words', async () => {
  const members = { permissions: async () => ['costs.view' as const] }
  expect(await requireWorkspacePermission(members, memberId('member-bob'), 'costs.view')).toEqual(['costs.view'])
  const refusal = requireWorkspacePermission(members, memberId('member-bob'), 'budgets.manage')
  await expect(refusal).rejects.toBeInstanceOf(MissingWorkspacePermission)
  await expect(refusal).rejects.toMatchObject({
    code: 'missing_workspace_permission',
    message: 'Your workspace role does not allow this: Manage budgets',
  })
})

test('a workspace admin holds every workspace permission, so a role missing one is not an admin', () => {
  expect(holdsEveryWorkspacePermission(workspacePermissions)).toBe(true)
  expect(
    holdsEveryWorkspacePermission(workspacePermissions.filter((permission) => permission !== 'audit.manage')),
  ).toBe(false)
  expect(holdsEveryWorkspacePermission([])).toBe(false)
})

test("a member's access holds without an end, and until its end", () => {
  expect(hasAccessAt({ accessExpiresAt: null }, 1_000)).toBe(true)
  expect(hasAccessAt({}, 1_000)).toBe(true)
  expect(hasAccessAt({ accessExpiresAt: 1_001 }, 1_000)).toBe(true)
  expect(hasAccessAt({ accessExpiresAt: 1_000 }, 1_000)).toBe(false)
})
