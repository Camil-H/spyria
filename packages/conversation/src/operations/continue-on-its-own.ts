import {
  type ChatId,
  continuationsOf,
  type DevLoopRules,
  type MemberId,
  type MessageId,
  messageId,
  rulesOf,
  systemActor,
  type WorkspaceId,
} from '@spyria/kernel'
import type { ConversationTransactor, UnitOfWork } from '../contracts/transactor.ts'
import {
  afterMergePhase,
  afterMergePromptOf,
  afterReviewPhase,
  budgetUsedUpOutcomeOf,
  type CarriedOver,
  continuationOf,
  continuationsUsedOutcomeOf,
  continuedLoop,
  type DevLoopPromptStep,
  finished,
  hasContinueSwitch,
  isActiveLoop,
  isContinuedAfterMerge,
  isContinuingOnItsOwn,
  isWakingReview,
  mergedOutcomeOf,
  reviewWaitMilliseconds,
  reviewWakePromptOf,
} from '../domain/dev-loop.ts'
import { NotChatOwner } from '../domain/errors.ts'
import { type ConversationChat, newMessage } from '../domain/message.ts'
import { MessageBody } from '../domain/message-body.ts'
import { isOpenPullRequest } from '../domain/pull-requests.ts'
import { endLoop, lockedLoopOf } from './advance-dev-loop.ts'
import { type AgentDependencies, appendNotice } from './agent-turn.ts'
import { devLoopActor, type Loop, loopOf, saveLoop } from './dev-loop-turns.ts'

type Dependencies = Pick<
  AgentDependencies,
  'transactor' | 'checkouts' | 'usedUpBudgetPeriodOf' | 'devLoopPollMilliseconds'
>
type Continuation = { text: string; phase: DevLoopPromptStep['phase']; carriedOver?: CarriedOver }
type ReviewJob = { workspaceId: WorkspaceId; loopId: MessageId; reviewId: number; reviewedNumber: number }

export const switchContinueOnItsOwn = (
  { transactor }: { transactor: ConversationTransactor },
  { chatId, memberId, isOn }: { chatId: ChatId; memberId: MemberId; isOn: boolean },
) =>
  transactor.run(async (unitOfWork) => {
    const { ownerId } = await unitOfWork.chats.get(chatId)
    if (ownerId !== memberId)
      throw new NotChatOwner(ownerId ? await unitOfWork.members.displayNameOf(ownerId) : 'the owner')
    const loop = loopOf(await unitOfWork.messages.devLoopCard(chatId))
    if (loop && hasContinueSwitch(loop.step) && isContinuingOnItsOwn(loop.step) !== isOn)
      await saveLoop(unitOfWork, loop, { ...loop.step, continueAfterMerge: isOn })
  })

const postContinuedLoop = async (
  unitOfWork: UnitOfWork,
  { loop, rules }: { loop: Loop; rules: DevLoopRules },
  continuation: number,
  { text, phase, carriedOver }: Continuation,
) => {
  const { workspaceId, chatId } = loop.card
  const actor = systemActor(devLoopActor, loop.ownerId)
  const promptId = messageId(crypto.randomUUID())
  const cardId = messageId(crypto.randomUUID())
  const prompt = newMessage({
    id: promptId,
    workspaceId,
    chatId,
    kind: 'member',
    authorId: loop.ownerId,
    body: MessageBody(text),
    step: { type: 'dev_loop_prompt', loopId: cardId, phase },
    createdAt: new Date(),
    replyToId: null,
  })
  await unitOfWork.messages.record({ type: 'message.posted', actor, message: prompt })
  await unitOfWork.messages.record({
    type: 'message.posted',
    actor,
    message: newMessage({
      id: cardId,
      workspaceId,
      chatId,
      kind: 'step',
      authorId: loop.ownerId,
      body: MessageBody('dev_loop'),
      step: continuedLoop(promptId, Date.now(), loop.step.repository, rules, continuation, carriedOver),
      createdAt: new Date(),
      replyToId: null,
    }),
  })
  await unitOfWork.agentJobs.prompt(prompt)
}

const continueOnItsOwn = async (
  { usedUpBudgetPeriodOf }: Dependencies,
  unitOfWork: UnitOfWork,
  { loop, chat, rules }: { loop: Loop; chat: ConversationChat; rules: DevLoopRules },
  continuation: Continuation,
) => {
  const continuations = continuationsOf(rules)
  const lastPrompt = await unitOfWork.messages.get(loop.step.lastPromptId)
  const next = continuationOf(loop.step) + 1
  if (next > continuations) return appendNotice(unitOfWork, lastPrompt, continuationsUsedOutcomeOf(continuations))
  const usedUpPeriod = chat.localSession ? null : await usedUpBudgetPeriodOf?.(loop.card.workspaceId, loop.ownerId)
  if (usedUpPeriod)
    return appendNotice(
      unitOfWork,
      lastPrompt,
      budgetUsedUpOutcomeOf(usedUpPeriod, await unitOfWork.members.displayNameOf(loop.ownerId)),
    )
  return postContinuedLoop(unitOfWork, { loop, rules }, next, continuation)
}

const isContinuingChat = (chat: ConversationChat) => !chat.isOwnerRemoved && !chat.archived && Boolean(chat.baseBranch)

const continuingRulesOf = async (unitOfWork: UnitOfWork, loop: Loop) => {
  const rules = rulesOf(await unitOfWork.devLoop.settings(), loop.step.repository)
  return rules.isOn && continuationsOf(rules) > 0 ? rules : undefined
}

export const continueLoopAfterMerge = (
  dependencies: Dependencies,
  { loopId, mergedNumber }: { workspaceId: WorkspaceId; loopId: MessageId; mergedNumber: number },
) =>
  dependencies.transactor.run(async (unitOfWork) => {
    const loop = await lockedLoopOf(unitOfWork, loopId)
    if (!loop?.step.remaining || !isContinuedAfterMerge(loop.step, mergedNumber)) return
    if ((await unitOfWork.messages.devLoopCard(loop.card.chatId))?.id !== loop.card.id) return
    const chat = await unitOfWork.chats.get(loop.card.chatId)
    if (!isContinuingChat(chat) || !chat.baseBranch) return
    if (isActiveLoop(loop.step)) await endLoop(unitOfWork, loop, finished(loop.step, mergedOutcomeOf(mergedNumber)))
    const rules = await continuingRulesOf(unitOfWork, loop)
    if (!rules) return
    return continueOnItsOwn(
      dependencies,
      unitOfWork,
      { loop, chat, rules },
      { text: afterMergePromptOf(mergedNumber, chat.baseBranch, loop.step.remaining), phase: afterMergePhase },
    )
  })

const reviewedLoopOf = async (unitOfWork: UnitOfWork, { loopId, reviewId, reviewedNumber }: ReviewJob) => {
  const reviewedCard = await unitOfWork.messages.find(loopId)
  if (!reviewedCard) return undefined
  await unitOfWork.agentTurns.lock(reviewedCard.chatId)
  const loop = loopOf(await unitOfWork.messages.devLoopCard(reviewedCard.chatId))
  if (!loop || loop.step.reviewId === reviewId || !isContinuingOnItsOwn(loop.step)) return undefined
  const chat = await unitOfWork.chats.get(loop.card.chatId)
  const pullRequest = (await unitOfWork.messages.pullRequestCard(loop.card.chatId))?.step
  const isReviewedPullRequest =
    pullRequest?.type === 'pull_request' && pullRequest.number === reviewedNumber && isOpenPullRequest(pullRequest)
  const rules = isContinuingChat(chat) && isReviewedPullRequest ? await continuingRulesOf(unitOfWork, loop) : undefined
  return rules && { loop, chat, rules, isWaiting: isActiveLoop(loop.step) }
}

const waitForGates = ({ devLoopPollMilliseconds }: Dependencies) => ({
  retryInMilliseconds: devLoopPollMilliseconds ?? reviewWaitMilliseconds,
})

export const continueLoopAfterReview = async (dependencies: Dependencies, job: ReviewJob) => {
  const { transactor, checkouts } = dependencies
  const reviewed = await transactor.run((unitOfWork) => reviewedLoopOf(unitOfWork, job))
  if (!reviewed || !checkouts) return undefined
  if (reviewed.isWaiting) return waitForGates(dependencies)
  const review = await checkouts.submittedReviewOf(
    { workspaceId: job.workspaceId, chatId: reviewed.loop.card.chatId },
    job.reviewedNumber,
    job.reviewId,
  )
  if (!isWakingReview(review)) return undefined
  return transactor.run(async (unitOfWork) => {
    const current = await reviewedLoopOf(unitOfWork, job)
    if (!current) return undefined
    if (current.isWaiting) return waitForGates(dependencies)
    const { loop } = current
    await continueOnItsOwn(dependencies, unitOfWork, current, {
      text: reviewWakePromptOf(job.reviewedNumber, review, loop.step.remaining),
      phase: afterReviewPhase,
      carriedOver: {
        pullRequestNumber: job.reviewedNumber,
        remaining: loop.step.remaining ?? null,
        reviewId: job.reviewId,
      },
    })
    return undefined
  })
}
