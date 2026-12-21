import { blankKind, DomainError, errorKind } from '@spyria/kernel'

class ProfileError extends DomainError {}

export const BlankDisplayName = blankKind('blank_display_name', 'A display name', ProfileError)
export const BlankProvider = blankKind('blank_provider', 'A provider', ProfileError)
export const UnsupportedProvider = errorKind(
  'unsupported_provider',
  (provider: string) => `${provider} is not a supported provider`,
  ProfileError,
)
export const ProviderNotAllowed = errorKind(
  'provider_not_allowed',
  (provider: string) => `${provider} is not allowed in this workspace`,
  ProfileError,
)
export const BlankSecret = blankKind('blank_secret', 'A secret', ProfileError)
export const CredentialNotFound = errorKind(
  'credential_not_found',
  (credentialId: string) => `LLM credential ${credentialId} was not found`,
  ProfileError,
)
export const NotOwnProfile = errorKind(
  'not_own_profile',
  () => 'A member can only change their own profile in their current workspace',
  ProfileError,
)
export const ToolConnectionsNotChecked = errorKind(
  'tool_connections_not_checked',
  (tools: string) => `The sign-ins to ${tools} could not be checked with the gateway`,
  ProfileError,
)
export const ToolNotInCatalog = errorKind(
  'tool_not_in_catalog',
  (tool: string) => `${tool} is not in this workspace's tools catalogue`,
  ProfileError,
)
export const ToolStillConnected = errorKind(
  'tool_still_connected',
  (tool: string) => `${tool} is still connected: disconnect it, then connect again`,
  ProfileError,
)
export const InvalidConnection = errorKind('invalid_connection', (reason: string) => reason, ProfileError)
export const ConnectionNotFound = errorKind(
  'connection_not_found',
  (connectionId: string) => `Workspace connection ${connectionId} was not found`,
  ProfileError,
)
export const ConnectionUnreachable = errorKind(
  'connection_unreachable',
  (url: string) => `No tools could be listed from ${url}`,
  ProfileError,
)
export const SecretRequired = errorKind(
  'secret_required',
  (header: string) => `Enter the ${header} header again to change the URL`,
  ProfileError,
)
export const InvalidAvatar = errorKind(
  'invalid_avatar',
  () => 'A profile picture must be a small PNG, JPEG or WebP image',
  ProfileError,
)
export const DuplicateConnectionName = errorKind(
  'duplicate_connection_name',
  (name: string) => `The catalogue already has a server named ${name}`,
  ProfileError,
)
export const ConnectionSetupFailed = errorKind(
  'connection_setup_failed',
  (name: string) => `${name} listed no tools after your sign-in: add it again and finish signing in`,
  ProfileError,
)
export const ConnectionSignInRefused = errorKind(
  'connection_sign_in_refused',
  (name: string, reason: string) => `${name} could not start its sign-in${reason ? `: ${reason}` : ''}`,
  ProfileError,
)
export const SignInNotStarted = errorKind('sign_in_not_started', (reason: string) => reason, ProfileError)
export const ConnectionSignInFailed = errorKind(
  'connection_sign_in_failed',
  (name: string, reason: string) => `${name} could not finish its sign-in${reason ? `: ${reason}` : ''}`,
  ProfileError,
)
export const SignInNotFinished = errorKind('sign_in_not_finished', (reason: string) => reason, ProfileError)
export class OAuthClientRequired extends ProfileError {
  static readonly code = 'oauth_client_required'
  readonly provider: string

  constructor(provider: string) {
    super(
      OAuthClientRequired.code,
      `${provider} lets no app register itself: enter the client ID and secret of your organization's OAuth app`,
    )
    this.provider = provider
  }

  override get details() {
    return { code: this.code, provider: this.provider }
  }
}
export const SignInWindowBlocked = errorKind(
  'sign_in_window_blocked',
  () => 'Your browser blocked the sign-in window. Allow pop-ups for Spyria, then try again.',
  ProfileError,
)
export const SignInWindowClosed = errorKind(
  'sign_in_window_closed',
  () => 'The sign-in window was closed before the sign-in finished. Try again.',
  ProfileError,
)
export const SignInReplaced = errorKind(
  'sign_in_replaced',
  () => 'Another sign-in started, so this one stopped waiting.',
  ProfileError,
)
export const ToolServerLimitReached = errorKind(
  'tool_server_limit_reached',
  (limit: number) =>
    `This workspace has the ${limit} tool servers of the free plan. An Admin can upgrade to Team to add more.`,
  ProfileError,
)
