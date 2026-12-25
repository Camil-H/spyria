import type { Job, Transact, ZeroContext } from '@spyria/db/zero-queries'
import {
  chatId,
  historyJobType,
  log,
  type MemberId,
  type MessageId,
  memberId,
  messageId,
  type WorkspaceId,
} from '@spyria/kernel'
import { z } from 'zod/mini'
import type {
  AgentChat,
  AgentConversation,
  AgentEventListener,
  AgentEventSockets,
  AgentHost,
  RepositoryCheckouts,
  SessionClassifier,
} from '../contracts/agent.ts'
import {
  type AgentEvent,
  agentJobTypes,
  contextUsageOf,
  isStoredAgentEvent,
  type TurnOutcome,
} from '../domain/agent-events.ts'
import { devLoopJobTypes } from '../domain/dev-loop.ts'
import type { BudgetPeriod } from '../domain/model-call-failures.ts'
import type { WorkspaceRead } from '../domain/workspace-reads.ts'
import { createPostgresExpiringHistoryTransactor } from '../integrations/postgres-history.ts'
import { createRuntimeAgentRuntimes, type SandboxProvider } from '../integrations/runtime-agent-runtimes.ts'
import { type AgentLlm, createSpyriaAgentClient } from '../integrations/spyria-agent-client.ts'
import { workspaceJobTypes } from '../integrations/workspace-jobs.ts'
import { createTransactingZeroTransactor } from '../integrations/zero-transactor.ts'
import {
  continueLoopAfterTurn,
  judgeLoopCi,
  pollLoopChecks,
  runLoop,
  stopLoopAfterLastFailure,
} from '../operations/advance-dev-loop.ts'
import { closeReopenedTurn, reopenAgentTurn, sweepAgentTurns } from '../operations/agent-turn-safety.ts'
import { authorizeToolCall } from '../operations/authorize-tool-call.ts'
import type { BrowserViewer } from '../operations/browser-sessions.ts'
import { callDevLoopTool, devLoopToolsOf } from '../operations/call-dev-loop-tool.ts'
import { callGitHubTool } from '../operations/call-github-tool.ts'
import { callSpyriaTool } from '../operations/call-spyria-tool.ts'
import { continueLoopAfterMerge, continueLoopAfterReview } from '../operations/continue-on-its-own.ts'
import { awaitTask, checkTask, delegateTask } from '../operations/delegate-task.ts'
import { expireHistory } from '../operations/expire-history.ts'
import { forwardToAgent } from '../operations/forward-to-agent.ts'
import { runGitAction } from '../operations/git-actions.ts'
import { githubToolPolicy, readGitHubToolsInChat } from '../operations/github-access.ts'
import { interruptOwnedTurns } from '../operations/interrupt-owned-turns.ts'
import {
  findModelCallTurn,
  findToolCallTurn,
  findWebSearchModel,
  recordContextSize,
  recordModelCallFailure,
  recordToolCall,
} from '../operations/model-calls.ts'
import { joinRunningTurn, promptAgent, startAgentSession } from '../operations/prompt-agent.ts'
import { applyPullRequestEvent } from '../operations/publish-branch.ts'
import { readPullRequestCommits } from '../operations/read-pull-request-commits.ts'
import {
  downloadWorkspaceFiles,
  readRuntimeMedia,
  readWorkspace,
  snapshotWorkspace,
  wakeWorkspace,
} from '../operations/read-workspace.ts'
import { recordAgentEventEndingLostTurns } from '../operations/record-agent-event.ts'
import { answerToolApproval } from '../operations/request-tool-approval.ts'
import { restartAgentSession } from '../operations/restart-session.ts'
import { promptWaitingChats } from '../operations/retry-agent.ts'
import { interruptAgent } from '../operations/stop-agent.ts'
import { watchMemberBrowser } from '../operations/watch-browser.ts'

type AgentJob = Omit<Job, 'transact'>

export const historyJobs = {
  [historyJobType]: async ({ workspaceId, transact }: Pick<Job, 'workspaceId' | 'transact'>) => {
    await expireHistory({ transactor: createPostgresExpiringHistoryTransactor(transact, workspaceId) })
  },
}

const id = z.string().check(z.minLength(1))
const promptPayload = z.object({ messageId: z.pipe(id, z.transform(messageId)) })
const startSessionPayload = z.object({ chatId: z.pipe(id, z.transform(chatId)) })
const interruptPayload = z.object({
  chatId: z.pipe(id, z.transform(chatId)),
  promptId: z.pipe(id, z.transform(messageId)),
  memberId: z.pipe(id, z.transform(memberId)),
})
const restartSessionPayload = z.object({
  chatId: z.pipe(id, z.transform(chatId)),
  memberId: z.pipe(id, z.transform(memberId)),
  promptId: z.nullable(z.pipe(id, z.transform(messageId))),
})
const loopPayload = z.object({ loopId: z.pipe(id, z.transform(messageId)) })
const afterTurnPayload = z.extend(loopPayload, { promptId: z.pipe(id, z.transform(messageId)) })
const afterMergePayload = z.extend(loopPayload, { mergedNumber: z.int().check(z.positive()) })
const afterReviewPayload = z.extend(loopPayload, {
  reviewId: z.int().check(z.positive()),
  reviewedNumber: z.int().check(z.positive()),
})
const pollChecksPayload = z.extend(loopPayload, { checksRunId: z.string() })
const memberRemovedPayload = z.object({
  memberId: z.pipe(id, z.transform(memberId)),
  actorId: z.pipe(id, z.transform(memberId)),
})

export const createAgentHandlers = ({
  transact,
  sandboxProvider,
  llm,
  classifier,
  eventSockets,
  now = Date.now,
  resumeAfterMilliseconds,
  devLoopPollMilliseconds,
  approvalWindowMilliseconds,
  spyriaAgentImage,
  checkouts,
  deployment,
  usedUpBudgetPeriodOf,
  onTurnPrompter,
  billing,
}: {
  transact: Transact
  sandboxProvider: SandboxProvider
  llm?: AgentLlm
  classifier?: SessionClassifier
  eventSockets: AgentEventSockets
  now?: () => number
  resumeAfterMilliseconds?: number
  devLoopPollMilliseconds?: number
  approvalWindowMilliseconds?: number
  spyriaAgentImage?: string
  checkouts?: RepositoryCheckouts
  deployment?: string
  usedUpBudgetPeriodOf?: (workspaceId: WorkspaceId, memberId: MemberId) => Promise<BudgetPeriod | null>
  onTurnPrompter?: (chat: AgentChat, prompterId: MemberId) => void
  billing?: ZeroContext['billing']
}) => {
  const runtimes = createRuntimeAgentRuntimes(transact, sandboxProvider, { spyriaAgentImage }, billing)
  const agentClient = createSpyriaAgentClient()
  const transactorOf = (id: WorkspaceId) => createTransactingZeroTransactor(transact, id)
  const dependenciesOf = (id: WorkspaceId) => ({
    transactor: transactorOf(id),
    runtimes,
    agentClient,
    eventSockets,
    classifier,
    checkouts,
    fixedLlm: llm,
    resumeAfterMilliseconds,
    devLoopPollMilliseconds,
    approvalWindowMilliseconds,
    deployment,
    usedUpBudgetPeriodOf,
    onTurnPrompter,
  })
  return {
    jobs: {
      [agentJobTypes.prompt]: ({ workspaceId, payload, isLastAttempt, isRetry = false }: AgentJob) =>
        promptAgent(dependenciesOf(workspaceId), {
          workspaceId,
          messageId: promptPayload.parse(payload).messageId,
          isLastAttempt,
          isRetry,
        }),
      [agentJobTypes.join]: ({ workspaceId, payload }: AgentJob) =>
        joinRunningTurn(dependenciesOf(workspaceId), { workspaceId, ...startSessionPayload.parse(payload) }),
      [agentJobTypes.startSession]: ({ workspaceId, payload }: AgentJob) =>
        startAgentSession(dependenciesOf(workspaceId), { workspaceId, ...startSessionPayload.parse(payload) }),
      [agentJobTypes.interrupt]: ({ workspaceId, payload }: AgentJob) =>
        interruptAgent(dependenciesOf(workspaceId), { workspaceId, ...interruptPayload.parse(payload) }),
      [agentJobTypes.restartSession]: ({ workspaceId, payload }: AgentJob) =>
        restartAgentSession(dependenciesOf(workspaceId), { workspaceId, ...restartSessionPayload.parse(payload) }),
      [agentJobTypes.sweep]: ({ workspaceId }: AgentJob) =>
        sweepAgentTurns(dependenciesOf(workspaceId), { workspaceId, now: now() }),
      [devLoopJobTypes.afterTurn]: ({ workspaceId, payload }: AgentJob) =>
        continueLoopAfterTurn(dependenciesOf(workspaceId), { workspaceId, ...afterTurnPayload.parse(payload) }),
      [devLoopJobTypes.afterMerge]: ({ workspaceId, payload }: AgentJob) =>
        continueLoopAfterMerge(dependenciesOf(workspaceId), { workspaceId, ...afterMergePayload.parse(payload) }),
      [devLoopJobTypes.afterReview]: ({ workspaceId, payload }: AgentJob) =>
        continueLoopAfterReview(dependenciesOf(workspaceId), { workspaceId, ...afterReviewPayload.parse(payload) }),
      [devLoopJobTypes.run]: ({ workspaceId, payload, isLastAttempt }: AgentJob) => {
        const job = { workspaceId, ...loopPayload.parse(payload) }
        return stopLoopAfterLastFailure(dependenciesOf(workspaceId), job, isLastAttempt, () =>
          runLoop(dependenciesOf(workspaceId), job),
        )
      },
      [devLoopJobTypes.pollChecks]: ({ workspaceId, payload, isLastAttempt }: AgentJob) => {
        const job = { workspaceId, ...pollChecksPayload.parse(payload) }
        return stopLoopAfterLastFailure(dependenciesOf(workspaceId), job, isLastAttempt, () =>
          pollLoopChecks(dependenciesOf(workspaceId), job),
        )
      },
      [devLoopJobTypes.ci]: ({ workspaceId, payload, isLastAttempt }: AgentJob) => {
        const job = { workspaceId, ...loopPayload.parse(payload) }
        return stopLoopAfterLastFailure(dependenciesOf(workspaceId), job, isLastAttempt, () =>
          judgeLoopCi(dependenciesOf(workspaceId), job, isLastAttempt),
        )
      },
      [workspaceJobTypes.memberRemoved]: ({ workspaceId, payload }: AgentJob) =>
        interruptOwnedTurns(dependenciesOf(workspaceId), { workspaceId, ...memberRemovedPayload.parse(payload) }),
    },
    openEvents: async (chat: AgentChat, conversation: AgentConversation, listener: AgentEventListener) =>
      agentClient.openEvents(
        conversation,
        (await transactorOf(chat.workspaceId).run(({ agentEvents }) =>
          agentEvents.lastOfConversation(chat.chatId, conversation.conversationId),
        )) ?? null,
        listener,
      ),
    recordEvent: async (chat: AgentChat, event: AgentEvent, turnPromptId?: MessageId) => {
      const contextUsage = contextUsageOf(event)
      if (contextUsage)
        await recordContextSize(dependenciesOf(chat.workspaceId), { chat, model: undefined, ...contextUsage })
      if (!isStoredAgentEvent(event)) return undefined
      const recorded = await recordAgentEventEndingLostTurns(
        { transactor: transactorOf(chat.workspaceId) },
        { ...chat, event, turnPromptId },
      )
      if (recorded.expiredSignIn) await runtimes.expireSignIn(chat, recorded.expiredSignIn)
      await runtimes.touch(chat)
      if ((event.update as { sessionUpdate?: string } | undefined)?.sessionUpdate === 'turn_end')
        void snapshotWorkspace(dependenciesOf(chat.workspaceId), chat).catch((error) =>
          log.error({
            event: 'workspace_snapshot.failed',
            body: 'Keeping the workspace snapshot failed',
            attributes: { 'workspace.id': chat.workspaceId, 'chat.id': chat.chatId },
            error,
          }),
        )
      return recorded
    },
    readPullRequestCommits: (chat: AgentChat, member: MemberId, number: number) =>
      readPullRequestCommits(dependenciesOf(chat.workspaceId), { chat, memberId: member, number }),
    readWorkspace: (chat: AgentChat, member: MemberId, read: WorkspaceRead, path: string) =>
      readWorkspace(dependenciesOf(chat.workspaceId), { chat, memberId: member, read, path }),
    watchBrowser: (chat: AgentChat, member: MemberId, viewer: BrowserViewer) =>
      watchMemberBrowser(dependenciesOf(chat.workspaceId), { chat, memberId: member, viewer }),
    readRuntimeMedia: (chat: AgentChat, member: MemberId, path: string) =>
      readRuntimeMedia(dependenciesOf(chat.workspaceId), { chat, memberId: member, path }),
    downloadWorkspaceFiles: (chat: AgentChat, member: MemberId, path: string) =>
      downloadWorkspaceFiles(dependenciesOf(chat.workspaceId), { chat, memberId: member, path }),
    callSpyriaTool: (input: Parameters<typeof callSpyriaTool>[1]) =>
      callSpyriaTool(dependenciesOf(input.chat.workspaceId), input),
    callDevLoopTool: (input: Parameters<typeof callDevLoopTool>[1]) =>
      callDevLoopTool(dependenciesOf(input.chat.workspaceId), input),
    devLoopToolsOf: (chat: AgentChat) => devLoopToolsOf(dependenciesOf(chat.workspaceId), chat),
    callGitHubTool: (input: Parameters<typeof callGitHubTool>[1]) =>
      callGitHubTool(dependenciesOf(input.chat.workspaceId), input),
    githubToolsInChat: (chat: AgentChat, member: MemberId) =>
      readGitHubToolsInChat(dependenciesOf(chat.workspaceId), { chat, memberId: member }),
    githubToolPolicy: (input: Parameters<typeof githubToolPolicy>[1]) =>
      githubToolPolicy(dependenciesOf(input.chat.workspaceId), input),
    runGitAction: (input: Parameters<typeof runGitAction>[1]) =>
      runGitAction(dependenciesOf(input.chat.workspaceId), input),
    applyPullRequestEvent: (workspaceId: WorkspaceId, input: Parameters<typeof applyPullRequestEvent>[1]) =>
      applyPullRequestEvent(dependenciesOf(workspaceId), input),
    wakeWorkspace: (chat: AgentChat, member: MemberId) =>
      wakeWorkspace(dependenciesOf(chat.workspaceId), { chat, memberId: member }),
    answerQuestion: async (chat: AgentChat, member: MemberId, questionId: string, answer: object) =>
      (await answerToolApproval(dependenciesOf(chat.workspaceId), { chat, memberId: member, questionId, answer })) ??
      forwardToAgent(
        dependenciesOf(chat.workspaceId),
        { chat, memberId: member, permission: 'chat.post' },
        (conversation) => agentClient.answerQuestion(conversation, questionId, { ...answer, answeredBy: member }),
      ),
    reopenTarget: (chat: AgentChat, closedPromptId?: string) =>
      reopenAgentTurn(dependenciesOf(chat.workspaceId), chat, closedPromptId),
    closeReopenedTurn: (chat: AgentChat, promptId: MessageId, outcome: TurnOutcome) =>
      closeReopenedTurn(dependenciesOf(chat.workspaceId), { chat, promptId, outcome }),
    promptWaiting: (host: AgentHost) => promptWaitingChats(dependenciesOf(host.workspaceId), host),
    modelCallTurn: (host: AgentHost, token: string) => findModelCallTurn(dependenciesOf(host.workspaceId), host, token),
    toolCallTurn: (host: AgentHost, token: string) => findToolCallTurn(dependenciesOf(host.workspaceId), host, token),
    webSearchModel: (chat: AgentChat, prompterId: MemberId) =>
      findWebSearchModel(dependenciesOf(chat.workspaceId), prompterId),
    delegate: (input: Parameters<typeof delegateTask>[1]) =>
      delegateTask(dependenciesOf(input.chat.workspaceId), input),
    awaitTask: (input: Parameters<typeof awaitTask>[1]) => awaitTask(dependenciesOf(input.chat.workspaceId), input),
    checkTask: (input: Parameters<typeof checkTask>[1]) => checkTask(dependenciesOf(input.chat.workspaceId), input),
    recordModelCallFailure: (call: Parameters<typeof recordModelCallFailure>[1]) =>
      recordModelCallFailure(dependenciesOf(call.chat.workspaceId), call),
    recordContextSize: (call: Parameters<typeof recordContextSize>[1]) =>
      recordContextSize(dependenciesOf(call.chat.workspaceId), call),
    authorizeToolCall: (
      input: Parameters<typeof authorizeToolCall>[1],
      checks: Parameters<typeof authorizeToolCall>[2],
    ) => authorizeToolCall(dependenciesOf(input.turn.chat.workspaceId), input, checks),
    recordToolCall: (workspace: WorkspaceId, call: Parameters<typeof recordToolCall>[1]) =>
      recordToolCall(dependenciesOf(workspace), call),
  }
}
