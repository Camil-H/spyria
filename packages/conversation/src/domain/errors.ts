import { blankKind, DomainError, errorKind } from '@spyria/kernel'

class ConversationError extends DomainError {}

export const BlankMessageBody = blankKind('blank_message_body', 'A message', ConversationError)
export const NotMessageAuthor = errorKind(
  'not_message_author',
  () => 'Only the author can change a message',
  ConversationError,
)
export const MessageDeleted = errorKind(
  'message_deleted',
  () => 'A deleted message cannot be changed',
  ConversationError,
)
export const NoThreadsInRuntimeChat = errorKind(
  'no_threads_in_runtime_chat',
  () => 'An AI chat has no threads',
  ConversationError,
)
export const InvalidQuotedMessage = errorKind(
  'invalid_quoted_message',
  () => 'A reply quotes a member’s or the agent’s message of this chat that is not deleted',
  ConversationError,
)
export const InvalidThreadRoot = errorKind(
  'invalid_thread_root',
  () => 'A thread starts on a message of this chat that is not a reply and not deleted',
  ConversationError,
)
export const MessageNotFound = errorKind(
  'message_not_found',
  (messageId: string) => `Message ${messageId} was not found`,
  ConversationError,
)
export const NoLlmKey = errorKind('no_llm_key', (notice: string) => notice, ConversationError)
export const InvalidRouting = errorKind('invalid_routing', (message: string) => message, ConversationError)
export const RunsOnNotChosen = errorKind('runs_on_not_chosen', (notice: string) => notice, ConversationError)
export const NotWorkspaceMember = errorKind(
  'not_workspace_member',
  () => 'Only members of this workspace can join a chat',
  ConversationError,
)
export const AlreadyParticipant = errorKind(
  'already_participant',
  () => 'This member is already in the chat',
  ConversationError,
)
export const NotParticipant = errorKind('not_participant', () => 'This member is not in the chat', ConversationError)
export const RoleNotFound = errorKind(
  'role_not_found',
  (roleId: string) => `Role ${roleId} was not found`,
  ConversationError,
)
export const RoleAboveOwn = errorKind(
  'role_above_own',
  () => 'You can only give a role within your own permissions',
  ConversationError,
)
export const OwnerRoleNotAssignable = errorKind(
  'owner_role_not_assignable',
  () => 'The Owner role cannot be given',
  ConversationError,
)
export const RuntimeOnlyFromChannel = errorKind(
  'runtime_only_from_channel',
  () => 'An AI chat starts only from a channel message',
  ConversationError,
)
export const AgentsNeverInDirectChats = errorKind(
  'agents_never_in_direct_chats',
  () => 'Agents can never reach a direct message',
  ConversationError,
)
export const NotForkable = errorKind('not_forkable', () => 'Only AI chats can be forked', ConversationError)
export const PublicChatOpenToAll = errorKind(
  'public_chat_open_to_all',
  () => 'Everyone can read and post in a public chat; make it private to restrict someone',
  ConversationError,
)
export const OwnerStays = errorKind(
  'owner_stays',
  () => 'The owner keeps the Owner role and stays in the chat',
  ConversationError,
)
export const ChatArchived = errorKind(
  'chat_archived',
  () => 'This chat is archived: its messages can no longer be sent, edited or deleted',
  ConversationError,
)

export const PullRequestNotInChat = errorKind(
  'pull_request_not_in_chat',
  (number: number) => `Pull request #${number} is not one of this chat's`,
  ConversationError,
)

export const NotChatOwner = errorKind(
  'not_chat_owner',
  (ownerName: string) => `Only ${ownerName} can change this in the chat`,
  ConversationError,
)

export const ChatFrozen = errorKind(
  'chat_frozen',
  () => 'This chat is frozen: its owner left the workspace',
  ConversationError,
)
export const AttachmentNotAllowed = errorKind(
  'attachment_not_allowed',
  () => 'Attach a file of up to 100 MB',
  ConversationError,
)
export const AttachmentTooLarge = errorKind('attachment_too_large', () => 'The file is over 100 MB', ConversationError)
export const ReplacedPathNotValid = errorKind(
  'replaced_path_not_valid',
  () => 'A new version replaces a file inside the workspace',
  ConversationError,
)
export const WorkspaceFileUnavailable = errorKind(
  'workspace_file_unavailable',
  () => 'This file is no longer in the workspace, or the runtime is not running',
  ConversationError,
)
export const WorkspaceDownloadTooLarge = errorKind(
  'workspace_download_too_large',
  () => 'This is over 2 GB: download the folders inside it one by one',
  ConversationError,
)
export const WorkspaceDownloadsBusy = errorKind(
  'workspace_downloads_busy',
  () => 'Other folders are being downloaded from this chat: try again in a few minutes',
  ConversationError,
)
export const WorkspaceFileChanged = errorKind(
  'workspace_file_changed',
  () => 'A file changed while the folder was packed: download it again',
  ConversationError,
)
export const TooManyPendingUploads = errorKind(
  'too_many_pending_uploads',
  () => 'Send or remove the files you already attached before adding more',
  ConversationError,
)
export const AttachmentStorageFull = errorKind(
  'attachment_storage_full',
  () => 'This workspace has no room left for attachments: delete messages with large files to make room',
  ConversationError,
)
export const TooManyAttachments = errorKind(
  'too_many_attachments',
  (maximum: number) => `A message can carry up to ${maximum} attachments`,
  ConversationError,
)
export const RuntimeMediaUnavailable = errorKind(
  'runtime_media_unavailable',
  () => 'This file can be shown only while the runtime is running',
  ConversationError,
)
export const AttachmentNotFound = errorKind(
  'attachment_not_found',
  () => 'This attachment is no longer available',
  ConversationError,
)
export const TooManyToolServersOff = errorKind(
  'too_many_tool_servers_off',
  () => 'A chat turns off at most 100 tool servers',
  ConversationError,
)
export const PromptPickedUp = errorKind(
  'prompt_picked_up',
  () => 'The agent has already picked up this message, so it can no longer be changed',
  ConversationError,
)
export const BrowserUnavailable = errorKind('browser_unavailable', (reason: string) => reason, ConversationError)
export const HistoryPeriodNotValid = errorKind(
  'history_period_not_valid',
  () => 'History is kept for 30 or 90 days, 1, 2, 5 or 7 years, or without limit',
  ConversationError,
)
export const HistoryPeriodSetByPlan = errorKind(
  'history_period_set_by_plan',
  () => 'This plan sets how long history is kept: only Enterprise lets an Admin choose',
  ConversationError,
)
export const MessageTooLong = errorKind(
  'message_too_long',
  (maximum: number) => `A message can hold up to ${maximum.toLocaleString('en')} characters`,
  ConversationError,
)
