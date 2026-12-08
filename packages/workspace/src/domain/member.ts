import { adminRoleId, isExternalGuestRole, type MemberId, MemberNotFound, type WorkspaceId } from '@spyria/kernel'
import {
  AccessEndForExternalGuestsOnly,
  AdminOnly,
  ExternalGuestProjects,
  ExternalGuestRoleChange,
  LastAdmin,
  OwnMembership,
} from './errors.ts'

export type Member = Readonly<{
  workspaceId: WorkspaceId
  id: MemberId
  role: string
  removedAt: number | null
  accessExpiresAt: number | null
}>

export const workspaceJobTypes = {
  memberRemoved: 'workspace.member-removed',
  purge: 'workspace.purge',
  halt: 'workspace.halt',
} as const

export const isActive = (member: Member | undefined): member is Member =>
  member !== undefined && member.removedAt === null

export const requireActiveMember = (member: Member | undefined, memberId: MemberId) => {
  if (!isActive(member)) throw new MemberNotFound(memberId)
  return member
}

export const requireAnotherMember = (memberId: MemberId, actorId: MemberId) => {
  if (memberId === actorId) throw new OwnMembership()
}

export const requireAnotherAdmin = (member: Member, activeAdminIds: readonly MemberId[]) => {
  if (member.role === adminRoleId && activeAdminIds.every((adminId) => adminId === member.id)) throw new LastAdmin()
}

export const requireSameSideOfTheWorkspace = (member: Member, role: string) => {
  if (isExternalGuestRole(member.role) !== isExternalGuestRole(role)) throw new ExternalGuestRoleChange()
}

export const requireExternalGuest = (member: Member) => {
  if (!isExternalGuestRole(member.role)) throw new AccessEndForExternalGuestsOnly()
  return member
}

export const organizesProjects = (member: Member | undefined) => isActive(member) && !isExternalGuestRole(member.role)

export const requireProjectOrganizer = (member: Member | undefined, memberId: MemberId) => {
  const active = requireActiveMember(member, memberId)
  if (!organizesProjects(active)) throw new ExternalGuestProjects()
  return active
}

export const requireAdmin = (member: Member | undefined) => {
  if (!isActive(member) || member.role !== adminRoleId) throw new AdminOnly()
  return member
}
