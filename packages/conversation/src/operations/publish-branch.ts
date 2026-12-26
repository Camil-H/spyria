import {
  type Actor,
  DomainError,
  type MemberId,
  type MessageId,
  memberBehind,
  messageId,
  requireChatPermission,
} from '@spyria/kernel'
import type { AgentChat } from '../contracts/agent.ts'
import type { ConversationTransactor } from '../contracts/transactor.ts'
import { devLoopJobTypes, isContinuedAfterMerge } from '../domain/dev-loop.ts'
import type { PullRequestChange } from '../domain/github-tools.ts'
import { type Message, newMessage } from '../domain/message.ts'
import { MessageBody } from '../domain/message-body.ts'
import {
  githubConnectionNoticeOf,
  isOpenPullRequest,
  noPublisher,
  type PublishAction,
  type PullRequestDraft,
  type PullRequestStep,
  publishToolOf,
  withRecordedReviews,
} from '../domain/pull-requests.ts'
import type { AgentDependencies } from './agent-turn.ts'
import { loopOf } from './dev-loop-turns.ts'
import { githubRefusalOf } from './github-access.ts'

type Dependencies = Pick<AgentDependencies, 'transactor' | 'runtimes' | 'agentClient' | 'checkouts'>
type Input = { chat: AgentChat; actor: Actor; action: PublishAction; draft: PullRequestDraft }
export type Publication = { isRefused: boolean; text: string; head?: string | null }

export const refused = (text: string): Publication => ({ isRefused: true, text })

const recordPullRequest = (
  { transactor }: { transactor: ConversationTransactor },
  {
    chat,
    actor,
    step,
    cardId,
    head,
  }: { chat: AgentChat; actor: Actor; step: PullRequestStep; cardId?: MessageId; head?: string },
) =>
  transactor.run(async ({ messages }) => {
    if (cardId) {
      const card = await messages.lock(cardId)
      return messages.record({
        type: 'message.step_changed',
        actor,
        message: {
          ...card,
          step: card.step?.type === 'pull_request' ? withRecordedReviews(step, card.step, head) : step,
        },
      })
    }
    await messages.record({
      type: 'message.posted',
      actor,
      message: newMessage({
        id: messageId(crypto.randomUUID()),
        workspaceId: chat.workspaceId,
        chatId: chat.chatId,
        kind: 'step',
        authorId: memberBehind(actor),
        body: MessageBody(step.type),
        step,
        createdAt: new Date(),
        replyToId: null,
      }),
    })
  })

type PullRequestEvent = {
  actor: Actor
  cardId: MessageId
  update: (step: PullRequestStep) => PullRequestStep
  changesRequestedReviewId?: number | undefined
}

export const applyPullRequestEvent = (
  { transactor }: { transactor: ConversationTransactor },
  { actor, cardId, update, changesRequestedReviewId }: PullRequestEvent,
) =>
  transactor.run(async ({ messages, devLoop }) => {
    const card = await messages.lock(cardId)
    if (card.step?.type !== 'pull_request') return
    const step = update(card.step)
    if (JSON.stringify(step) !== JSON.stringify(card.step))
      await messages.record({ type: 'message.step_changed', actor, message: { ...card, step } })
    const loop = loopOf(await messages.devLoopCard(card.chatId))
    if (!loop) return
    const isReviewOfCurrentPullRequest =
      changesRequestedReviewId !== undefined &&
      isOpenPullRequest(step) &&
      (await messages.pullRequestCard(card.chatId))?.id === card.id
    if (changesRequestedReviewId !== undefined && isReviewOfCurrentPullRequest)
      await devLoop.enqueue(devLoopJobTypes.afterReview, {
        loopId: loop.card.id,
        reviewId: changesRequestedReviewId,
        reviewedNumber: step.number,
      })
    if (card.step.state !== 'merged' && step.state === 'merged' && isContinuedAfterMerge(loop.step, step.number))
      await devLoop.enqueue(devLoopJobTypes.afterMerge, { loopId: loop.card.id, mergedNumber: step.number })
  })

const pushAndRecord = async (
  { runtimes, agentClient, checkouts, transactor }: Required<Dependencies>,
  {
    chat,
    actor,
    publisherId,
    publisherName,
    action,
    card,
    draft,
  }: Input & { publisherId: MemberId; publisherName: string; card: Message | undefined },
): Promise<Publication> => {
  const pushed = await checkouts.pushBranch(chat, publisherId, async (branch, prerequisite) => {
    const endpoint = await runtimes.endpointOf(chat)
    return endpoint
      ? agentClient.bundleBranch(endpoint, branch, prerequisite)
      : { failure: 'The runtime is asleep: wake it, then push again' }
  })
  if (!pushed) return refused(githubConnectionNoticeOf(publisherName))
  if (pushed.failure) return refused(pushed.failure)
  await transactor.run(({ chats }) =>
    chats.recordPush({ chatId: chat.chatId, actor, branch: pushed.branch, head: pushed.head ?? null }),
  )
  const endpoint = pushed.head && (await runtimes.endpointOf(chat))
  if (endpoint) await agentClient.actOnWorkspace(endpoint, 'pushed', { head: pushed.head })
  const pullRequest = card?.step?.type === 'pull_request' ? card.step : undefined
  const openPullRequest = pullRequest && isOpenPullRequest(pullRequest) ? pullRequest : undefined
  if (!openPullRequest && action === 'push') return { isRefused: false, text: `Pushed ${pushed.branch}` }
  const step = openPullRequest
    ? await checkouts.refreshPullRequest(chat, publisherId, openPullRequest)
    : await checkouts.openPullRequest(chat, publisherId, draft)
  await recordPullRequest(
    { transactor },
    { chat, actor, step, cardId: openPullRequest && card?.id, head: pushed.head ?? undefined },
  )
  return {
    isRefused: false,
    head: pushed.head ?? null,
    text: openPullRequest
      ? `Pushed ${pushed.branch} to pull request #${step.number} (${step.commits} commits): ${step.url}`
      : `Opened pull request #${step.number}: ${step.url}`,
  }
}

const publishingChatOf = (
  { transactor }: Pick<Dependencies, 'transactor'>,
  chat: AgentChat,
  memberId: MemberId,
  tool: string,
) =>
  transactor.run(async (unitOfWork) => {
    const { chats, members, messages } = unitOfWork
    await requireChatPermission(chats, chat.chatId, memberId, 'chat.read')
    const stored = await chats.get(chat.chatId)
    return {
      ...stored,
      memberName: await members.displayNameOf(memberId),
      refusal: await githubRefusalOf(unitOfWork, chat.chatId, memberId, tool),
      card: await messages.pullRequestCard(chat.chatId),
    }
  })

const refusedOnDomainError = (error: unknown) => {
  if (error instanceof DomainError) return refused(error.message)
  throw error
}

export const publishBranch = async (dependencies: Dependencies, { chat, actor, action, draft }: Input) => {
  const { checkouts } = dependencies
  const memberId = memberBehind(actor)
  if (!memberId) return refused(noPublisher)
  const tool = publishToolOf(action)
  const { refusal, memberName, baseBranch, name, card } = await publishingChatOf(dependencies, chat, memberId, tool)
  if (!baseBranch || !checkouts) return refused('This chat has no repository')
  if (refusal) return refused(refusal)
  return pushAndRecord(
    { ...dependencies, checkouts },
    {
      chat,
      actor,
      publisherId: memberId,
      publisherName: memberName,
      action,
      card,
      draft: { ...draft, title: draft.title.trim() || name },
    },
  ).catch(refusedOnDomainError)
}

export const updatePullRequest = async (
  dependencies: Dependencies,
  { chat, actor, change }: { chat: AgentChat; actor: Actor; change: PullRequestChange },
): Promise<Publication> => {
  const { transactor, checkouts } = dependencies
  const memberId = memberBehind(actor)
  if (!memberId) return refused(noPublisher)
  const tool = 'update_pull_request'
  const { refusal, baseBranch, card } = await publishingChatOf(dependencies, chat, memberId, tool)
  if (!baseBranch || !checkouts) return refused('This chat has no repository')
  if (refusal) return refused(refusal)
  const pullRequest = card?.step?.type === 'pull_request' && isOpenPullRequest(card.step) ? card.step : undefined
  if (!card || !pullRequest) return refused('This chat has no open pull request: open one first')
  try {
    const step = await checkouts.updatePullRequest(chat, memberId, pullRequest, change)
    await recordPullRequest({ transactor }, { chat, actor, step, cardId: card.id })
    return { isRefused: false, text: `Updated pull request #${step.number}: ${step.url}` }
  } catch (error) {
    return refusedOnDomainError(error)
  }
}
