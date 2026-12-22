import { DomainError, errorKind } from './errors.ts'
import type { MemberId } from './ids.ts'

export const workspacePermissions = [
  'members.invite',
  'members.manage',
  'roles.manage',
  'sso.manage',
  'github.manage',
  'tools.manage',
  'providers.manage',
  'runtimes.manage',
  'costs.view',
  'budgets.manage',
  'audit.view',
  'audit.manage',
  'billing.manage',
  'history.manage',
] as const
export type WorkspacePermission = (typeof workspacePermissions)[number]
export type WorkspaceRole = Readonly<{ id: string; name: string; permissions: readonly WorkspacePermission[] }>
export type SignedInThrough = 'account' | 'workspace sso' | 'claimed domain' | 'email code'

export const workspacePermissionLabels: Record<WorkspacePermission, string> = {
  'members.invite': 'Invite members',
  'members.manage': 'Change roles and remove members',
  'roles.manage': 'Manage roles',
  'sso.manage': 'Set up SSO',
  'github.manage': 'Connect GitHub',
  'tools.manage': 'Manage the tools catalogue',
  'providers.manage': 'Manage AI providers',
  'runtimes.manage': 'Manage runtime hosts and local sessions',
  'costs.view': 'View costs',
  'budgets.manage': 'Manage budgets',
  'audit.view': 'View the audit log',
  'audit.manage': 'Change how long audit records are kept',
  'billing.manage': 'Manage the plan and billing',
  'history.manage': 'Change how long chat history is kept',
}

export const adminRoleId = 'admin'
export const memberRoleId = 'member'
export const externalGuestRoleId = 'external-guest'

export const builtInWorkspaceRoles: readonly WorkspaceRole[] = [
  { id: adminRoleId, name: 'Admin', permissions: workspacePermissions },
  { id: memberRoleId, name: 'Member', permissions: [] },
  { id: externalGuestRoleId, name: 'External guest', permissions: [] },
]

export const isExternalGuestRole = (roleId: string) => roleId === externalGuestRoleId

export const hasAccessAt = ({ accessExpiresAt }: { accessExpiresAt?: number | null }, now: number) =>
  accessExpiresAt === null || accessExpiresAt === undefined || accessExpiresAt > now

export const canGrantWorkspaceRole = (
  ownPermissions: readonly WorkspacePermission[],
  role: { permissions: readonly WorkspacePermission[] },
) => role.permissions.every((permission) => ownPermissions.includes(permission))

export const MissingWorkspacePermission = errorKind(
  'missing_workspace_permission',
  (permission: WorkspacePermission) =>
    `Your workspace role does not allow this: ${workspacePermissionLabels[permission]}`,
  DomainError,
)

export const requirePermissionIn = (permissions: readonly WorkspacePermission[], permission: WorkspacePermission) => {
  if (!permissions.includes(permission)) throw new MissingWorkspacePermission(permission)
  return permissions
}

export const requireWorkspacePermission = async (
  members: { permissions(memberId: MemberId): Promise<readonly WorkspacePermission[]> },
  memberId: MemberId,
  permission: WorkspacePermission,
) => requirePermissionIn(await members.permissions(memberId), permission)

export const holdsEveryWorkspacePermission = (permissions: readonly string[]) =>
  workspacePermissions.every((permission) => permissions.includes(permission))

export const NotWorkspaceAdmin = errorKind(
  'not_workspace_admin',
  () => 'Only a workspace admin can do this',
  DomainError,
)
