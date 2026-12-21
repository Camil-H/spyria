import type { Transactor } from '@spyria/kernel'
import type {
  ChatRepository,
  ChatRoleRepository,
  ChatRuntimeRepository,
  DeletedWorkspace,
  DomainClaimRepository,
  InvitationRepository,
  MemberAccess,
  MembershipRepository,
  PlanLimits,
  ProjectRepository,
  WorkspaceEventLog,
  WorkspaceRepository,
  WorkspaceRoleRepository,
} from './repositories.ts'

export type UnitOfWork = {
  workspaces: WorkspaceRepository
  memberships: MembershipRepository
  projects: ProjectRepository
  chats: ChatRepository
  chatRoles: ChatRoleRepository
  workspaceRoles: WorkspaceRoleRepository
  chatRuntimes: ChatRuntimeRepository
  invitations: InvitationRepository
  memberAccess: MemberAccess
  workspaceEvents: WorkspaceEventLog
  domainClaims: DomainClaimRepository
  planLimits: PlanLimits
}

export type WorkspaceTransactor = Transactor<UnitOfWork>
export type DeletedWorkspaceTransactor = Transactor<{ deletedWorkspace: DeletedWorkspace }>
