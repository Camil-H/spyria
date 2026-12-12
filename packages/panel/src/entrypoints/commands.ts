import type { ChatId, MemberId, WorkspaceId } from '@spyria/kernel'
import type { BrowserMessage } from '../domain/browser.ts'
import type { WorkspaceRead, WorkspaceReading } from '../domain/workspace.ts'

type Command<Input, Result = unknown> = (input: Input & { workspaceId: WorkspaceId }) => Promise<Result>
export type BrowserConnection = { send(message: object): void; close(): void }
export type GitActionOutcome = { isRefused: boolean; text: string; conflicts?: string[] | undefined }

export type PanelCommands = {
  inviteMember: Command<{ chatId: ChatId; memberId: MemberId; roleId: string }>
  changeMemberRole: Command<{ chatId: ChatId; memberId: MemberId; roleId: string }>
  removeMember: Command<{ chatId: ChatId; memberId: MemberId }>
  leaveChat: Command<{ chatId: ChatId }>
  switchChatToolServer: Command<{ chatId: ChatId; connectionId: string; isOn: boolean }>
  readWorkspace: Command<{ chatId: ChatId; read: WorkspaceRead; path: string }, WorkspaceReading>
  wakeWorkspace: Command<{ chatId: ChatId }>
  saveBrowserDownload: (input: { workspaceId: WorkspaceId; token: string; onRefused: (reason: string) => void }) => void
  downloadWorkspaceFiles: (input: {
    workspaceId: WorkspaceId
    chatId: ChatId
    path: string
    onRefused: (reason: string) => void
  }) => void
  openBrowser: (
    input: { workspaceId: WorkspaceId; chatId: ChatId },
    onMessage: (message: BrowserMessage) => void,
  ) => BrowserConnection
  publishBranch: Command<
    { chatId: ChatId; action: 'push' | 'pull_request'; draft: { title: string; body: string } },
    { isRefused: boolean; text: string }
  >
  githubToolsInChat: Command<{ chatId: ChatId }, readonly string[]>
  runGitAction: Command<{ chatId: ChatId; action: 'commit' | 'update'; message: string }, GitActionOutcome>
  sendMessage: Command<{ chatId: ChatId; text: string }>
}
