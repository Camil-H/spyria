import type { ChatId, MemberId, MessageId, WorkspaceId } from '@spyria/kernel'
import type { Attachment } from '../domain/attachments.ts'
import type { GitAction, GitActionOutcome } from '../domain/git-actions.ts'
import type { HistorySetting } from '../domain/history.ts'
import type { PublishAction, PullRequestDraft } from '../domain/pull-requests.ts'
import type { RunsOn } from '../domain/session-routing.ts'
import type {
  CommandOutputFrame,
  DelegatedFrame,
  QuestionFrame,
  SessionStartedFrame,
  SessionStartsOnNextMessageFrame,
  StoredFrame,
  StreamFrame,
  WorkspaceFrame,
} from '../domain/streamed-reply.ts'
import type { WorkspaceRead, WorkspaceReading } from '../domain/workspace-reads.ts'
import type { ChatRoutingRead } from '../queries/get-chat-routing.ts'
import type { QuestionAnswer } from './endpoints.ts'

type Command<Input, Result = string> = (input: Input & { workspaceId: WorkspaceId }) => Promise<Result>

export type ConversationCommands = {
  sendMessage: Command<{
    chatId: ChatId
    text: string
    threadRootId?: MessageId | undefined
    quotedMessageId?: MessageId | undefined
    attachments?: readonly Attachment[] | undefined
  }>
  uploadAttachment: Command<{ chatId: ChatId; file: File }, Attachment>
  readMedia: Command<{ path: string }, Blob>
  editMessage: Command<{ messageId: MessageId; text: string }>
  deleteMessage: Command<{ messageId: MessageId }>
  markChatRead: Command<{ chatId: ChatId }>
  markThreadRead: Command<{ chatId: ChatId; threadRootId: MessageId }>
  stopAgent: Command<{ chatId: ChatId }>
  retryAgent: Command<{ chatId: ChatId }>
  restartSession: Command<{ chatId: ChatId }>
  stopRuntime: Command<{ chatId: ChatId }>
  startRuntimeFromMessage: Command<{ messageId: MessageId }>
  forkChat: Command<{ sourceChatId: ChatId; workingBranch: string | null }>
  listBranches: Command<{ repository: string }, string[]>
  listRepositories: Command<object, { fullName: string; defaultBranch: string }[]>
  inviteMember: Command<{ chatId: ChatId; memberId: MemberId; roleId: string }>
  changeMemberRole: Command<{ chatId: ChatId; memberId: MemberId; roleId: string }>
  removeMember: Command<{ chatId: ChatId; memberId: MemberId }>
  joinChat: Command<{ chatId: ChatId }>
  leaveChat: Command<{ chatId: ChatId }>
  switchChatToolServer: Command<{ chatId: ChatId; connectionId: string; isOn: boolean }>
  saveDraft: Command<{ chatId: ChatId; text: string }, void>
  commandOutput: Command<{ chatId: ChatId; stepId: string }>
  connectTool: Command<{ tool: string }, unknown>
  githubToolsInChat: Command<{ chatId: ChatId }, readonly string[]>
  updateChatRouting: Command<{
    chatId: ChatId
    sessionModel?: string
    subagentPolicy?: 'auto' | 'same_as_main'
    runsOn?: RunsOn
    adapterModel?: string
    reasoningEffort?: string
  }>
  chatRouting: Command<{ chatId: ChatId }, ChatRoutingRead>
  answerQuestion: Command<{ chatId: ChatId; questionId: string; answer: QuestionAnswer }, number>
  readWorkspace: Command<{ chatId: ChatId; read: WorkspaceRead; path: string }, WorkspaceReading>
  wakeWorkspace: Command<{ chatId: ChatId }, void>
  saveBrowserDownload: (input: { workspaceId: WorkspaceId; token: string; onRefused: (reason: string) => void }) => void
  downloadWorkspaceFiles: (input: {
    workspaceId: WorkspaceId
    chatId: ChatId
    path: string
    onRefused: (reason: string) => void
  }) => void
  publishBranch: Command<
    { chatId: ChatId; action: PublishAction; draft: PullRequestDraft },
    { isRefused: boolean; text: string }
  >
  runGitAction: Command<{ chatId: ChatId; action: GitAction; message: string }, GitActionOutcome>
  readHistoryPeriod: Command<object, HistorySetting>
  saveHistoryPeriod: Command<{ periodDays: number | null }, HistorySetting>
}

export type AgentStream = {
  subscribe(
    workspaceId: WorkspaceId,
    chatId: ChatId,
    listener: (
      frame:
        | StreamFrame
        | StoredFrame
        | QuestionFrame
        | WorkspaceFrame
        | DelegatedFrame
        | CommandOutputFrame
        | SessionStartedFrame
        | SessionStartsOnNextMessageFrame,
    ) => void,
  ): () => void
}
