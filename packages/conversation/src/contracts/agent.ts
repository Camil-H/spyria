import type {
  ChatId,
  HarnessId,
  ListedModel,
  MemberId,
  MessageId,
  Model,
  RuntimeHostId,
  WorkspaceId,
} from '@spyria/kernel'
import type { AgentEvent } from '../domain/agent-events.ts'
import type { SubmittedReview } from '../domain/dev-loop.ts'
import type {
  Issue,
  IssueFilter,
  IssueSummary,
  PullRequestChange,
  PullRequestChecks,
  ReviewThread,
} from '../domain/github-tools.ts'
import type { PullRequestDraft, PullRequestStep } from '../domain/pull-requests.ts'
import type { DelegatedFrame, QuestionFrame } from '../domain/streamed-reply.ts'
import type { DownloadFailure, PreparedDownload } from '../domain/workspace-downloads.ts'

export class AgentStartFailure extends Error {}

export type AgentChat = Readonly<{ workspaceId: WorkspaceId; chatId: ChatId }>
export type AgentHost = Readonly<{ workspaceId: WorkspaceId; hostId: RuntimeHostId }>
export type AgentInterrupt = Readonly<{ chatId: ChatId; promptId: MessageId; memberId: MemberId }>
export type SessionRestart = Readonly<{ chatId: ChatId; memberId: MemberId; promptId: MessageId | null }>
type AgentSocket = { send(data: string): void; close(): void }
type AgentSocketListener = { onOpen(): void; onMessage(data: string): unknown; onClose(error?: string): void }
export type AgentTransport = {
  gatewayUrl: string
  fetch(request: {
    method: string
    path: string
    headers?: Record<string, string>
    body?: string
    timeoutMilliseconds?: number
  }): Promise<{ status: number; body: string }>
  openSocket(path: string, listener: AgentSocketListener): AgentSocket
  startBrowser(owner: MemberId, options: { signInHours?: number }): Promise<void>
  stopBrowser(owner: MemberId): Promise<void>
  openBrowser(owner: MemberId, listener: AgentSocketListener): AgentSocket
  openBrowserFile(owner: MemberId, fileId: string, listener: AgentSocketListener): AgentSocket
}
export type AgentEndpoint = Readonly<{
  transport: AgentTransport
  apiKey: string
  conversationId: string | null
}>
export type AgentConversation = AgentEndpoint & { conversationId: string }
export type RuntimeReadiness =
  | { state: 'ready'; endpoint: AgentEndpoint; signedIn: readonly string[] }
  | { state: 'starting' }
  | { state: 'host_offline' }
  | { state: 'host_starting' }
  | { state: 'hours_used_up'; reason: 'limit' | 'trial' | 'unpaid' }
  | { state: 'archived' }
  | { state: 'failed'; failure: string | null }

export type AgentRuntimes = {
  ensureRunning(chat: AgentChat): Promise<RuntimeReadiness>
  endpointOf(chat: AgentChat): Promise<AgentEndpoint | undefined>
  isWaitingOnHost(chat: AgentChat): Promise<boolean>
  rememberConversation(chat: AgentChat, conversationId: string): Promise<string>
  forgetConversation(chat: AgentChat): Promise<void>
  issueLlmToken(chat: AgentChat): Promise<string>
  chatOfLlmToken(host: AgentHost, token: string): Promise<ChatId | undefined>
  chatsOnHost(host: AgentHost): Promise<ChatId[]>
  touch(chat: AgentChat): Promise<void>
  expireSignIn(chat: AgentChat, tool: string): Promise<void>
  snapshotOf(chat: AgentChat): Promise<string | undefined>
  keepSnapshot(chat: AgentChat, snapshot: string): Promise<void>
}

export type RuntimeRetrier = { retry(chat: AgentChat): Promise<void> }

type AgentLastEvent = Readonly<{ id: string; seq: number | null; timestamp: string }>
export type AgentEventListener = { onEvent(event: AgentEvent): void; onClose(): void }
export type AgentLlmChoice = Readonly<
  { effort?: string; resumeSessionId?: string; adapterModel?: string } & ({ harness: HarnessId } | { pi: PiLaunch })
>
export type PiModel = Readonly<
  Pick<Model, 'id' | 'name' | 'contextWindow'> & { reasoning: boolean; readsImages: boolean }
>
export type PiLaunch = Readonly<{
  models: readonly PiModel[]
  compactionModel: string
  compaction?: Readonly<{ reserveTokens: number; keepRecentTokens: number }>
}>
export type SubConversation = Readonly<{ parentConversationId: string }>
export type RepositoryCheckout = Readonly<{
  url: string
  token: string
  baseBranch: string
  workingBranch: string
  startBranch?: string
  author?: GitAuthor
  setupCommand?: string
}>
type WorkspaceAction = 'fetch' | 'merge' | 'branch' | 'pushed' | 'repository' | 'screenshot' | 'checks'
type BranchBundle = Readonly<{ bundle: string } | { failure: string }>
export type BundleOf = (branch: string, prerequisite: string | null) => Promise<BranchBundle>
export type GitAuthor = Readonly<{ name: string; email: string }>
type FetchedBundle = Readonly<{ head: string; bundle: string } | { failure: string }>
export type RepositoryRead = Readonly<{ repository: string; branch: string | null; path: string | null }>
type RepositoryArchive = Readonly<{ branch: string; head: string; archive: string } | { failure: string }>
export type PullRequestCommit = Readonly<{ sha: string; message: string; author: string; committedAt: string }>
export type PullRequestCommits = Readonly<{
  commits: readonly PullRequestCommit[]
  diffs: readonly string[]
  total: number
}>
export type RepositoryCheckouts = {
  checkoutOf(chat: AgentChat): Promise<RepositoryCheckout | undefined>
  pushBranch(
    chat: AgentChat,
    publisherId: MemberId,
    bundleOf: BundleOf,
  ): Promise<{ branch: string; head?: string | undefined; failure?: string } | undefined>
  fetchBundle(chat: AgentChat, branch: string | null, runtimeHeads: string[]): Promise<FetchedBundle>
  repositoryArchiveOf(chat: AgentChat, read: RepositoryRead): Promise<RepositoryArchive>
  authorOf(chat: AgentChat, ownerId: MemberId): Promise<GitAuthor | undefined>
  openPullRequest(chat: AgentChat, publisherId: MemberId, draft: PullRequestDraft): Promise<PullRequestStep>
  refreshPullRequest(chat: AgentChat, publisherId: MemberId, pullRequest: PullRequestStep): Promise<PullRequestStep>
  updatePullRequest(
    chat: AgentChat,
    publisherId: MemberId,
    pullRequest: PullRequestStep,
    change: PullRequestChange,
  ): Promise<PullRequestStep>
  reviewThreadsOf(chat: AgentChat, number: number): Promise<ReviewThread[]>
  submittedReviewOf(chat: AgentChat, number: number, reviewId: number): Promise<SubmittedReview>
  checkRunsOf(chat: AgentChat, number: number): Promise<PullRequestChecks>
  pullRequestCommitsOf(chat: AgentChat, number: number): Promise<PullRequestCommits>
  issuesOf(chat: AgentChat, filter: IssueFilter): Promise<IssueSummary[]>
  issueOf(chat: AgentChat, number: number): Promise<Issue>
}
type AgentAttachment = Readonly<{ id: string; name: string; content: Uint8Array; replaces?: string | undefined }>
export type SavedAttachment = Readonly<{ path: string; mediaType: string }>
export type AgentClient = {
  createConversation(
    conversation: AgentConversation,
    llmToken: string,
    llm: AgentLlmChoice,
    sub?: SubConversation,
    checkout?: RepositoryCheckout,
  ): Promise<void>
  switchModel(conversation: AgentConversation, model: string | undefined, thoughtLevel?: string): Promise<void>
  sendMessage(
    conversation: AgentConversation,
    text: string,
    promptId?: MessageId,
    attachments?: readonly SavedAttachment[],
  ): Promise<void>
  joinTurn(
    conversation: AgentConversation,
    text: string,
    promptId: MessageId,
    attachments?: readonly SavedAttachment[],
  ): Promise<boolean>
  saveAttachment(conversation: AgentConversation, attachment: AgentAttachment): Promise<string>
  answerQuestion(conversation: AgentConversation, questionId: string, answer: object): Promise<number>
  statusOf(conversation: AgentConversation): Promise<string | undefined>
  interrupt(conversation: AgentConversation, promptId?: MessageId): Promise<void>
  restartConversation(conversation: AgentConversation): Promise<string>
  deleteConversation(conversation: AgentConversation): Promise<void>
  readWorkspace(endpoint: AgentEndpoint, path: string): Promise<object | undefined>
  readMedia(endpoint: AgentEndpoint, path: string): Promise<Uint8Array<ArrayBuffer> | undefined>
  prepareDownload(endpoint: AgentEndpoint, path: string): Promise<PreparedDownload | { failure: DownloadFailure }>
  forgetDownload(endpoint: AgentEndpoint, token: string): Promise<void>
  readDownloadChunk(
    endpoint: AgentEndpoint,
    token: string,
    range: Readonly<{ start: number; end: number }>,
  ): Promise<Uint8Array<ArrayBuffer> | undefined>
  bundleBranch(endpoint: AgentEndpoint, branch: string, prerequisite: string | null): Promise<BranchBundle>
  actOnWorkspace(
    endpoint: AgentEndpoint,
    action: WorkspaceAction,
    body: object,
  ): Promise<Readonly<{ failure: string } | { [field: string]: unknown }>>
  openEvents(conversation: AgentConversation, last: AgentLastEvent | null, listener: AgentEventListener): AgentSocket
}

export type AgentEventSockets = {
  ensureOpen(chat: AgentChat, conversation: AgentConversation, promptId: MessageId | null): Promise<void>
  stopStreaming(chat: AgentChat, promptId: MessageId): void
  streamDelegated(chat: AgentChat, frame: DelegatedFrame): void
  showQuestion(chat: AgentChat, frame: QuestionFrame): void
  hideQuestion(chat: AgentChat, questionId: string): void
  showSessionStartsOnNextMessage(chat: AgentChat): void
}

type ClassifierCall = Readonly<{
  chat: AgentChat
  prompterId: MemberId
  ownerId: MemberId | null
  model: Model
  request: object
}>
export type SessionClassifier = {
  listedModels(): readonly ListedModel[]
  readsImages(modelId: string): Promise<boolean>
  classify(
    call: ClassifierCall,
  ): Promise<{ body: unknown; inputTokens: number; outputTokens: number } | { failure: string }>
}
