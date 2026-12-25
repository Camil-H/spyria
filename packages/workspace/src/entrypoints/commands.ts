import type {
  BrowserSettings,
  ChatId,
  ChatPermission,
  ChatVisibility,
  DevLoopSettings,
  MemberId,
  ProjectId,
  RepositoryAccessChange,
  SetupCommand,
  WorkspaceId,
  WorkspacePermission,
} from '@spyria/kernel'
import type { Chat } from '../domain/chat.ts'
import type { DomainClaimView } from '../domain/domain-claim.ts'
import type { GitHubRepository, GitHubSettingsInput, GitHubSettingsView } from '../domain/github.ts'
import type { Name } from '../domain/name.ts'
import type { ChatsPolicy } from '../domain/project.ts'
import type { SpyriaVersionView } from '../domain/spyria-version.ts'
import type { SsoPreset, SsoSettingsView, SsoSuggestion, WorkspaceAddresses } from '../domain/sso.ts'

type Command<Input> = (input: Input & { workspaceId: WorkspaceId }) => Promise<string>

export type WorkspaceCommands = {
  createProject: Command<{ name: Name }>
  createChat: Command<{ type: Chat['type']; visibility?: ChatVisibility; name: Name; projectId: ProjectId | null }>
  openDirectChat: Command<{ memberId: MemberId }>
  moveChat: Command<{ chatId: ChatId; projectId: ProjectId | null }>
  reorderChats: Command<{ chatIds: readonly ChatId[] }>
  archiveChat: Command<{ chatId: ChatId }>
  archiveProject: Command<{ projectId: ProjectId; chatsPolicy: ChatsPolicy }>
  renameChat: Command<{ chatId: ChatId; name: Name }>
  changeVisibility: Command<{ chatId: ChatId; visibility: ChatVisibility }>
  joinChat: Command<{ chatId: ChatId }>
  leaveChat: Command<{ chatId: ChatId }>
  renameProject: Command<{ projectId: ProjectId; name: Name }>
  inviteMember: Command<{ email: string; role: string; accessDays?: number | null }>
  revokeInvite: Command<{ invitationId: string }>
  changeMemberRole: Command<{ memberId: MemberId; role: string }>
  removeMember: Command<{ memberId: MemberId }>
  endMemberSessions: Command<{ memberId: MemberId }>
  changeGuestAccess: Command<{ memberId: MemberId; accessDays: number | null }>
  transferChat: Command<{ chatId: ChatId; ownerId: MemberId }>
  createChatRole: Command<{ name: string; permissions: readonly ChatPermission[] }>
  updateChatRole: Command<{ roleId: string; name: string; permissions: readonly ChatPermission[] }>
  deleteChatRole: Command<{ roleId: string }>
  createWorkspaceRole: Command<{ name: string; permissions: readonly WorkspacePermission[] }>
  updateWorkspaceRole: Command<{ roleId: string; name: string; permissions: readonly WorkspacePermission[] }>
  deleteWorkspaceRole: Command<{ roleId: string }>
  deleteWorkspace: Command<{ confirmation: 'DELETE' }>
  setDevLoop: Command<{ settings: DevLoopSettings | null }>
  setSetupCommands: Command<{ commands: readonly SetupCommand[] }>
  setBrowserSettings: Command<{ settings: BrowserSettings }>
  setRepositoryAccess: Command<RepositoryAccessChange>
  readSsoSettings: (input: {
    workspaceId: WorkspaceId
  }) => Promise<{ settings: SsoSettingsView | null; suggestion?: SsoSuggestion }>
  readAddressesToCheck: (input: {
    workspaceId: WorkspaceId
  }) => Promise<{ atOtherDomains: WorkspaceAddresses; everyone: WorkspaceAddresses }>
  readSignInPreset: (input: { workspaceId: WorkspaceId }) => Promise<SsoPreset | null>
  readSeatNotice: (input: { workspaceId: WorkspaceId }) => Promise<{ addsPaidSeat: boolean }>
  confirmSsoSettings: (input: {
    workspaceId: WorkspaceId
    form: HTMLFormElement
  }) => Promise<{ status: string; message?: string }>
  stopSso: (input: { workspaceId: WorkspaceId }) => Promise<void>
  readDomainClaims: (input: { workspaceId: WorkspaceId }) => Promise<DomainClaimView[]>
  claimDomain: (input: { workspaceId: WorkspaceId; domain: string }) => Promise<DomainClaimView[]>
  verifyDomainClaim: (input: { workspaceId: WorkspaceId; domain: string }) => Promise<DomainClaimView[]>
  releaseDomainClaim: (input: { workspaceId: WorkspaceId; domain: string }) => Promise<DomainClaimView[]>
  readSpyriaVersion: (input: { workspaceId: WorkspaceId }) => Promise<SpyriaVersionView>
  upgradeSpyria: (input: { workspaceId: WorkspaceId; version: string }) => Promise<void>
  readGitHubSettings: (input: { workspaceId: WorkspaceId }) => Promise<GitHubSettingsView | null>
  isGitHubConfigured: (input: { workspaceId: WorkspaceId }) => Promise<boolean>
  saveGitHubSettings: (input: GitHubSettingsInput & { workspaceId: WorkspaceId }) => Promise<GitHubSettingsView | null>
  startGitHubAppCreation: (input: {
    workspaceId: WorkspaceId
    organization: string
  }) => Promise<{ formAction: string; manifest: string }>
  listRepositories: (input: { workspaceId: WorkspaceId }) => Promise<GitHubRepository[]>
  listBranches: (input: { workspaceId: WorkspaceId; repository: string }) => Promise<string[]>
  createDevChat: Command<{
    name: Name
    projectId: ProjectId | null
    repository: string
    baseBranch: string
    visibility?: ChatVisibility
  }>
}
