import { blankKind, DomainError, errorKind } from '@spyria/kernel'

class WorkspaceError extends DomainError {}

export const BlankName = blankKind('blank_name', 'A name', WorkspaceError)
export const ProjectNotFound = errorKind(
  'project_not_found',
  (projectId: string) => `Project ${projectId} was not found`,
  WorkspaceError,
)
export const SourceChatArchived = errorKind(
  'source_chat_archived',
  () => 'An AI chat cannot start from an archived chat',
  WorkspaceError,
)
export const InvalidEmail = errorKind('invalid_email', (email: string) => `${email} is not an email`, WorkspaceError)
export const AlreadyMember = errorKind(
  'already_member',
  (email: string) => `${email} is already a member of this workspace`,
  WorkspaceError,
)
export const InviteAlreadyPending = errorKind(
  'invite_already_pending',
  (email: string) => `${email} already has a pending invite`,
  WorkspaceError,
)
export const InviteNotFound = errorKind(
  'invite_not_found',
  (invitationId: string) => `Invite ${invitationId} is not pending`,
  WorkspaceError,
)
export const OwnMembership = errorKind(
  'own_membership',
  () => 'You can neither change your own role nor remove yourself',
  WorkspaceError,
)
export const ExternalGuestRoleChange = errorKind(
  'external_guest_role_change',
  () => 'An external guest becomes a member, or a member an external guest, only by being removed and invited again',
  WorkspaceError,
)
export const InsiderAsExternalGuest = errorKind(
  'insider_as_external_guest',
  (domain: string) => `Addresses at ${domain} belong to this workspace's organization: invite them as members`,
  WorkspaceError,
)
export const ExternalGuestsNeedAccountSignIn = errorKind(
  'external_guests_need_account_sign_in',
  () =>
    'External guests sign in with Google or Microsoft, which this Spyria does not offer, or with a code sent by email, which this Spyria cannot send: ask whoever installed it to add Google or Microsoft sign-in or email sending, then invite them',
  WorkspaceError,
)
export const InvitedGuestNeedsAccountSignIn = errorKind(
  'invited_guest_needs_account_sign_in',
  (hasAccountSignIn: boolean, hasEmailCode: boolean) => {
    if (hasAccountSignIn && hasEmailCode)
      return "You are invited as a guest, and guests sign in with Google or Microsoft: choose one of them rather than the workspace's own sign-in, or ask for a code by email on the sign-in screen."
    if (hasAccountSignIn)
      return "You are invited as a guest, and guests sign in with Google or Microsoft: choose one of them rather than the workspace's own sign-in."
    if (hasEmailCode)
      return "You are invited as a guest, and guests do not use the workspace's own sign-in: ask for a code by email on the sign-in screen."
    return 'You are invited as a guest, but guests sign in with Google or Microsoft, which this Spyria does not offer yet: tell the person who invited you.'
  },
  WorkspaceError,
)
export const ExternalGuestsNeedClaimedDomain = errorKind(
  'external_guests_need_claimed_domain',
  () =>
    'A workspace that enforces single sign-on admits external guests once it has claimed its domain in Single sign-on',
  WorkspaceError,
)
export const AccessEndForExternalGuestsOnly = errorKind(
  'access_end_for_external_guests_only',
  () => 'Only an external guest has an end to their access',
  WorkspaceError,
)
export const InvalidAccessDays = errorKind(
  'invalid_access_days',
  (days: number, maximumDays: number) => `Access ends after 1 to ${maximumDays} days, not ${days}`,
  WorkspaceError,
)
export const LastAdmin = errorKind(
  'last_admin',
  () => 'The last admin of a workspace can be neither demoted nor removed',
  WorkspaceError,
)
export const ChatOwnerExternalGuest = errorKind(
  'chat_owner_external_guest',
  () => 'A chat can be transferred only to a member of the workspace, not to an external guest',
  WorkspaceError,
)
export const ChatOwnerActive = errorKind(
  'chat_owner_active',
  () => 'Only a chat whose owner left the workspace can be transferred',
  WorkspaceError,
)
export const InvalidSsoSettings = errorKind('invalid_sso_settings', (reason: string) => reason, WorkspaceError)
export const EmailNotConfirmed = errorKind(
  'email_not_confirmed',
  () => 'Your provider did not confirm this address',
  WorkspaceError,
)
export const SsoDiscoveryFailed = errorKind(
  'sso_discovery_failed',
  (issuer: string) =>
    `The discovery of ${issuer} failed: check that the issuer is right and reachable from this Spyria`,
  WorkspaceError,
)
export const WorkspaceCreationClosed = errorKind(
  'workspace_creation_closed',
  () => 'This Spyria already has a workspace: ask the person who runs it for a link that creates yours',
  WorkspaceError,
)
export const WorkspaceLinkNotValid = errorKind(
  'workspace_link_not_valid',
  () => 'This link is not valid, has expired or was already used: ask the person who runs this Spyria for a new one',
  WorkspaceError,
)
export const OneOrganizationOnly = errorKind(
  'one_organization_only',
  () => 'This Spyria serves one organization, which has its workspace already: ask one of its Admins to invite you',
  WorkspaceError,
)
export const InvalidGitHubSettings = errorKind('invalid_github_settings', (reason: string) => reason, WorkspaceError)
export const GitHubNotConfigured = errorKind(
  'github_not_configured',
  () => 'No GitHub App is configured for this workspace',
  WorkspaceError,
)
export const GitHubRefused = errorKind(
  'github_refused',
  (reason: string) => `GitHub refused: ${reason}`,
  WorkspaceError,
)
export const GitHubUnreachable = errorKind(
  'github_unreachable',
  (reason: string) => `GitHub could not be reached: ${reason}`,
  WorkspaceError,
)
export const GitHubPermissionMissing = errorKind(
  'github_permission_missing',
  (permission: string) => `Ask a GitHub admin to accept the ${permission} permission for this workspace's GitHub App`,
  WorkspaceError,
)
export const RepositoryNotGranted = errorKind(
  'repository_not_granted',
  (repository: string) => `${repository} is not granted to the workspace's GitHub App`,
  WorkspaceError,
)
export const BranchNotFound = errorKind(
  'branch_not_found',
  (repository: string, branch: string) => `${repository} has no branch ${branch}`,
  WorkspaceError,
)
export const InvalidBranchName = errorKind(
  'invalid_branch_name',
  (branch: string) => `${branch} is not a valid branch name`,
  WorkspaceError,
)
export const BaseBranchNotWorkable = errorKind(
  'base_branch_not_workable',
  (branch: string) => `${branch} is the base branch of this chat: choose another branch for the fork`,
  WorkspaceError,
)
export const BranchChoiceConflict = errorKind(
  'branch_choice_conflict',
  () => 'A fork either works on a branch or starts a new branch from one, not both',
  WorkspaceError,
)
export const BranchNeedsRepository = errorKind(
  'branch_needs_repository',
  () => 'Only a fork of a chat on a repository works on a branch',
  WorkspaceError,
)
export const InvalidRoleName = errorKind(
  'invalid_role_name',
  () => 'A role name has 1 to 40 characters',
  WorkspaceError,
)
export const ReservedRoleName = errorKind(
  'reserved_role_name',
  (name: string) => `${name} is the name of a built-in role`,
  WorkspaceError,
)
export const RoleNameTaken = errorKind(
  'role_name_taken',
  (name: string) => `A role named ${name} already exists`,
  WorkspaceError,
)
export const UnknownChatPermission = errorKind(
  'unknown_chat_permission',
  (permission: string) => `${permission} is not a chat permission`,
  WorkspaceError,
)
export const CustomRoleNotFound = errorKind(
  'custom_role_not_found',
  (roleId: string) => `${roleId} is not a custom role of this workspace`,
  WorkspaceError,
)
export const RoleInUse = errorKind(
  'role_in_use',
  (name: string, holders: string) => `${name} is held by ${holders}; change their role first`,
  WorkspaceError,
)
export const UnknownWorkspacePermission = errorKind(
  'unknown_workspace_permission',
  (permission: string) => `${permission} is not a workspace permission`,
  WorkspaceError,
)
export const WorkspaceRoleNotFound = errorKind(
  'workspace_role_not_found',
  (roleId: string) => `${roleId} is not a role of this workspace`,
  WorkspaceError,
)
export const RoleNotGrantable = errorKind(
  'role_not_grantable',
  (name: string) => `${name} has permissions your own role does not have`,
  WorkspaceError,
)
export const AdminOnly = errorKind('admin_only', () => 'Only an Admin can delete this workspace', WorkspaceError)
export const InvalidDevLoopSettings = errorKind(
  'invalid_dev_loop_settings',
  () =>
    'Each command gate needs a name of its own, a command and a timeout of 1 to 120 minutes; fixes go from 0 to 10; a repository has at most 20 gates, one code review, one pull request and one CI gate, and only CI may follow the pull request; the time limit goes from 10 minutes to 24 hours and a cost limit is above 0',
  WorkspaceError,
)
export const InvalidSetupCommands = errorKind(
  'invalid_setup_commands',
  () => 'Each setup command needs a command of at most 2,000 characters, with one command per repository',
  WorkspaceError,
)
export const ClaimedDomainNotInvited = errorKind(
  'claimed_domain_not_invited',
  (domain: string) =>
    `${domain} belongs to your organization's workspace, which has not invited you: ask one of its Admins for an invite. Addresses at ${domain} cannot create a workspace of their own.`,
  WorkspaceError,
)
export const InvalidDomain = errorKind(
  'invalid_domain',
  (domain: string) => `${domain} is not a domain name, such as example.com`,
  WorkspaceError,
)
export const DomainClaimedElsewhere = errorKind(
  'domain_claimed_elsewhere',
  (domain: string) => `${domain} belongs to another workspace of this Spyria: its addresses can join only that one`,
  WorkspaceError,
)
export const OutsideClaimedDomains = errorKind(
  'outside_claimed_domains',
  (email: string) => `This workspace signs in only addresses at its own domains, and ${email} is not one of them`,
  WorkspaceError,
)
export const ClaimWouldLockYouOut = errorKind(
  'claim_would_lock_you_out',
  (domain: string) =>
    `Your own address is at ${domain}, which would be outside this workspace's domains: you could no longer sign in`,
  WorkspaceError,
)
export const ClaimNeedsSso = errorKind(
  'claim_needs_sso',
  () => 'Enforce SSO first: a claimed domain signs in through your provider',
  WorkspaceError,
)
export const DomainClaimNotFound = errorKind(
  'domain_claim_not_found',
  (domain: string) => `${domain} is not claimed by this workspace`,
  WorkspaceError,
)
export const VerificationRecordNotFound = errorKind(
  'verification_record_not_found',
  (domain: string) =>
    `The TXT record was not found at ${domain} yet: DNS changes can take a few minutes, sometimes hours. Try again later`,
  WorkspaceError,
)
export const SignInThroughClaimingProvider = errorKind(
  'sign_in_through_claiming_provider',
  (email: string) => `${email} signs in through your organization's provider: enter your address to sign in`,
  WorkspaceError,
)
export const NoAccountSignIn = errorKind(
  'no_account_sign_in',
  () =>
    'This Spyria has no sign-in of its own for members to use instead: an operator sets up Google, Microsoft or OIDC',
  WorkspaceError,
)
export const SsoAddressMismatch = errorKind(
  'sso_address_mismatch',
  (email: string) => `Sign in as ${email} to confirm the provider: nothing was changed`,
  WorkspaceError,
)
export const MicrosoftSignInNameMismatch = errorKind(
  'microsoft_sign_in_name_mismatch',
  (email: string, signInName: string) =>
    `Microsoft signed you in as ${signInName}, but your address here is ${email}: nothing was changed. An Admin whose address here is their Microsoft sign-in name can set up the provider.`,
  WorkspaceError,
)
export const SsoAccountOfAnotherMember = errorKind(
  'sso_account_of_another_member',
  () =>
    'This account at the provider already signs in as another member of this workspace. Sign in with your own to confirm the provider: nothing was changed',
  WorkspaceError,
)
export const AccountBoundElsewhere = errorKind(
  'account_bound_elsewhere',
  (email: string) => `${email} already signs in with another account: sign in with that one`,
  WorkspaceError,
)
export const InstanceBeingSetUp = errorKind(
  'instance_being_set_up',
  () => 'This Spyria is being set up: open the setup link to create its first workspace',
  WorkspaceError,
)
export const FreeWorkspaceNeedsAccount = errorKind(
  'free_workspace_needs_account',
  () =>
    "A free workspace is created with an account of this Spyria. Once it exists, an Admin can make your organization's provider its way in, in Workspace settings.",
  WorkspaceError,
)

export const InvalidBrowserSettings = errorKind(
  'invalid_browser_settings',
  () =>
    'Addresses are host names or IP addresses, at most 200 in each list and each once; sign-ins last from 1 hour to 30 days',
  WorkspaceError,
)
export const WorkspaceSuspended = errorKind(
  'workspace_suspended',
  (name: string) =>
    `${name} is suspended: nobody can sign in to it until the people who run this Spyria turn it back on. Nothing in it is erased.`,
  WorkspaceError,
)
export const MemberLimitReached = errorKind(
  'member_limit_reached',
  (limit: number) =>
    `This workspace has the ${limit} members of the free plan, pending invites included. An Admin can upgrade to Team to invite more.`,
  WorkspaceError,
)
export const ExternalGuestsNotOnPlan = errorKind(
  'external_guests_not_on_plan',
  () => 'The free plan has no external guests. An Admin can upgrade to Team to invite them.',
  WorkspaceError,
)
export const JoinOverMemberLimit = errorKind(
  'join_over_member_limit',
  (workspaceName: string, limit: number) =>
    `${workspaceName} has the ${limit} members of the free plan, so you cannot join it yet. An Admin of it can upgrade to Team to let you in.`,
  WorkspaceError,
)
export const GuestJoinNotOnPlan = errorKind(
  'guest_join_not_on_plan',
  (workspaceName: string) =>
    `${workspaceName} is on the free plan, which has no external guests. An Admin of it can upgrade to Team to let you in.`,
  WorkspaceError,
)
export const CustomRolesNotOnPlan = errorKind(
  'custom_roles_not_on_plan',
  () => 'The free plan has the built-in roles only. An Admin can upgrade to Team to create custom roles.',
  WorkspaceError,
)
export const BrowserSiteRulesNotOnPlan = errorKind(
  'browser_site_rules_not_on_plan',
  () =>
    'Allowing and blocking sites is part of the Enterprise plan. The lists already saved stay in force, and addresses can be removed from them.',
  WorkspaceError,
)

export const TermsNotAccepted = errorKind(
  'terms_not_accepted',
  () => 'Accept the Terms of Service and the Privacy Policy to create your workspace.',
  WorkspaceError,
)
export const ReservedChatId = errorKind(
  'reserved_chat_id',
  (id: string) => `${id} is kept for a direct message`,
  WorkspaceError,
)
export const NotTheirDirectChat = errorKind(
  'not_their_direct_chat',
  () => 'This chat is not a direct message between these two members',
  WorkspaceError,
)
export const DirectChatNotArchivable = errorKind(
  'direct_chat_not_archivable',
  () => 'A direct message cannot be archived',
  WorkspaceError,
)
export const DirectChatOutsideProjects = errorKind(
  'direct_chat_outside_projects',
  () => 'A direct message stays under DM, outside any project',
  WorkspaceError,
)
export const NoDirectChatWithSelf = errorKind(
  'no_direct_chat_with_self',
  () => 'A direct message is with another member',
  WorkspaceError,
)
