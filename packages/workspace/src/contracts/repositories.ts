import type {
  BrowserSettings,
  ChatId,
  ChatPermission,
  ChatRole,
  DevLoopSettings,
  MemberId,
  ProjectId,
  RepositoryRestrictions,
  SetupCommand,
  WorkspacePermission,
  WorkspaceRole,
} from '@spyria/kernel'
import type { Chat, ChatChange } from '../domain/chat.ts'
import type { DomainClaimsOf } from '../domain/domain-claim.ts'
import type { Invitation } from '../domain/invitation.ts'
import type { Member } from '../domain/member.ts'
import type { WorkspaceLimits } from '../domain/plan-limits.ts'
import type { Project } from '../domain/project.ts'
import type { RoleHolders, StoredChatRole, StoredWorkspaceRole, WorkspaceRoleHolders } from '../domain/role.ts'

export type ProjectRepository = {
  get(projectId: ProjectId): Promise<Project>
  add(project: Project): Promise<void>
  save(project: Project): Promise<void>
}

export type ChatRepository = {
  get(chatId: ChatId): Promise<Chat>
  find(chatId: ChatId): Promise<Chat | undefined>
  record(change: ChatChange): Promise<void>
  listByProject(projectId: ProjectId): Promise<Chat[]>
  permissions(chatId: ChatId, memberId: MemberId): Promise<readonly ChatPermission[]>
  participantRoles(chatId: ChatId): Promise<{ memberId: MemberId; permissions: readonly ChatPermission[] }[]>
  changeRole(change: { chatId: ChatId; memberId: MemberId; roleId: string; actorId: MemberId }): Promise<void>
  listRuntimeChats(): Promise<Chat[]>
  participatedBy(memberId: MemberId): Promise<Chat[]>
  removeParticipant(change: { chatId: ChatId; memberId: MemberId; actorId: MemberId }): Promise<void>
  includeParticipant(change: { chatId: ChatId; memberId: MemberId; actorId: MemberId }): Promise<void>
  sharesAChat(memberIds: readonly [MemberId, MemberId]): Promise<boolean>
  transfer(change: { chat: Chat; ownerId: MemberId; actorId: MemberId }): Promise<void>
  placeInSidebar(placement: { memberId: MemberId; chatIds: readonly ChatId[] }): Promise<void>
  file(filing: { chatId: ChatId; memberId: MemberId; projectId: ProjectId | null }): Promise<void>
  projectOf(placement: { chatId: ChatId; memberId: MemberId }): Promise<ProjectId | null>
}

export type ChatRoleRepository = {
  get(roleId: string): Promise<StoredChatRole | undefined>
  list(): Promise<ChatRole[]>
  holders(roleId: string): Promise<RoleHolders>
  add(role: ChatRole): Promise<void>
  save(role: ChatRole): Promise<void>
  remove(roleId: string): Promise<void>
}

export type WorkspaceRoleRepository = {
  get(roleId: string): Promise<StoredWorkspaceRole | undefined>
  lock(roleId: string): Promise<StoredWorkspaceRole | undefined>
  list(): Promise<WorkspaceRole[]>
  holders(roleId: string): Promise<WorkspaceRoleHolders>
  add(role: WorkspaceRole): Promise<void>
  save(role: WorkspaceRole): Promise<void>
  remove(roleId: string): Promise<void>
}

export type WorkspaceRepository = {
  isDeleted(): Promise<boolean>
  scheduleDeletion(deletion: { purgeAt: number; haltDelayMilliseconds: number; actorId: MemberId }): Promise<void>
  suspend(suspension: { haltDelaysMilliseconds: readonly number[]; actorId: MemberId }): Promise<boolean>
  resume(): Promise<boolean>
  setDevLoop(settings: DevLoopSettings | null): Promise<void>
  setSetupCommands(commands: readonly SetupCommand[]): Promise<void>
  browserSettings(): Promise<BrowserSettings>
  setBrowserSettings(settings: BrowserSettings): Promise<void>
  repositoryRestrictions(): Promise<RepositoryRestrictions>
  lockRepositoryRestrictions(): Promise<RepositoryRestrictions>
  setRepositoryRestrictions(restrictions: RepositoryRestrictions): Promise<void>
}

type WorkspaceCleanup = { isPending: boolean; failed: readonly { type: string; count: number }[] }

export type DeletedWorkspace = {
  isDeleted(): Promise<boolean>
  isSuspended(): Promise<boolean>
  lockPurge(): Promise<{ dueInMilliseconds: number } | undefined>
  halt(): Promise<void>
  pause(): Promise<void>
  release(): Promise<void>
  deleteLater(delayMilliseconds: number): Promise<void>
  cleanup(): Promise<WorkspaceCleanup>
  reportFailedCleanup(cleanup: WorkspaceCleanup): Promise<void>
  retryFailedCleanupLater(delayMilliseconds: number): Promise<void>
  deleteChunk(): Promise<number>
  deleteAll(): Promise<void>
}

export type MembershipRepository = {
  get(memberId: MemberId): Promise<Member | undefined>
  lock(memberId: MemberId): Promise<Member | undefined>
  findByEmail(email: string): Promise<Member | undefined>
  permissions(memberId: MemberId): Promise<readonly WorkspacePermission[]>
  activeAdminIds(): Promise<MemberId[]>
  countActiveInsiders(): Promise<number>
  save(member: Member): Promise<void>
}

export type InvitationRepository = {
  lock(invitationId: string): Promise<Invitation | undefined>
  lockOpen(email: string): Promise<Invitation | undefined>
  countPendingInsiders(now: number): Promise<number>
  add(invitation: Invitation): Promise<void>
  save(invitation: Invitation): Promise<void>
}

export type PlanLimits = {
  lock(): Promise<WorkspaceLimits>
  takeSeat(seat: { memberId: MemberId; purchasedBy: MemberId }): Promise<void>
  releaseSeat(): Promise<void>
}

export type DomainClaimRepository = {
  of(domain: string): Promise<DomainClaimsOf>
}

export type MemberAccess = {
  revoke(memberId: MemberId): Promise<void>
  endSessions(memberId: MemberId): Promise<void>
  stopTurnsLater(change: { memberId: MemberId; actorId: MemberId }): Promise<void>
  regrantToolsLater(memberId: MemberId): Promise<void>
}

export type WorkspaceEventLog = {
  record(event: { type: string; actorId: MemberId; payload: object }): Promise<void>
  recordBySystem(event: { type: string; job: string; payload: object }): Promise<void>
}

export type ChatRuntimeRepository = {
  remove(chatId: ChatId): Promise<void>
  stop(chatId: ChatId): Promise<void>
}

export type GitHubRepositories = {
  branches(fullName: string): Promise<string[]>
}
