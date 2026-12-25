import type { Snapshot } from '@spyria/db'
import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { branchPullRequestsOf } from '../domain/pull-requests.ts'
import { panelChatIn } from './panel-chat.ts'

export const getBranchPullRequests = (workspaceId: WorkspaceId, chatId: ChatId) => (snapshot: Snapshot) => {
  const chat = panelChatIn(snapshot, workspaceId, chatId)
  const steps = snapshot.pinnedSteps
    .filter((message) => message.workspaceId === workspaceId && message.chatId === chatId)
    .toSorted((first, second) => second.seq - first.seq)
    .map(({ step }) => step)
  return branchPullRequestsOf(steps, chat?.gitBranch ?? null)
}
