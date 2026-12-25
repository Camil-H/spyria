import {
  continuationsOf,
  type DevLoopRules,
  type MessageId,
  messageId,
  rulesOf,
  systemActor,
  type WorkspaceId,
} from '@spyria/kernel'
import type { AgentChat, AgentEndpoint } from '../contracts/agent.ts'
import type { UnitOfWork } from '../contracts/transactor.ts'
import {
  afterMergePhase,
  afterMergePromptOf,
  budgetUsedUpOutcomeOf,
  type CheckResult,
  checksFixPromptOf,
  checksPollMilliseconds,
  ciFixPromptOf,
  ciPollMilliseconds,
  ciQuietMilliseconds,
  ciVerdictOf,
  commandGroupAt,
  conflictFixPromptOf,
  conflictOutcomeOf,
  continuationOf,
  continuationsUsedOutcomeOf,
  continuedLoop,
  type DevLoopPromptStep,
  type DevLoopStep,
  devLoopJobTypes,
  failedAt,
  failedJobOutcome,
  finished,
  handOffOutcomeOf,
  isActiveLoop,
  isContinuedAfterMerge,
  isPolledByAnotherJob,
  isSameStep,
  limitOutcomeOf,
  mergedOutcomeOf,
  noCiOutcomeOf,
  notRunOutcome,
  notUpdatedOutcomeOf,
  pausedOutcome,
  readyOutcomeOf,
  reconsiderPromptOf,
  refusedPushOutcomeOf,
  restarted,
  reviewFixPromptOf,
  reviewRequestOf,
  reviewVerdictOf,
  runningAt,
  stepNameOf,
  stopOutcomeOf,
  stopped,
  turnedOffOutcome,
  unreadHeadOutcomeOf,
  updateFailureOf,
  withFinishedChecks,
  withOutcomes,
} from '../domain/dev-loop.ts'
import { checkRunsTextOf } from '../domain/github-tools.ts'
import { newMessage } from '../domain/message.ts'
import { MessageBody } from '../domain/message-body.ts'
import { isOpenPullRequest } from '../domain/pull-requests.ts'
import { agentWorkspacePathOf, runtimeHeadsOf } from '../domain/workspace-reads.ts'
import { type AgentDependencies, appendNotice } from './agent-turn.ts'
import { devLoopActor, type Loop, loopOf, saveLoop } from './dev-loop-turns.ts'
import { runGitAction } from './git-actions.ts'
import { publishBranch } from './publish-branch.ts'

type Dependencies = Pick<
  AgentDependencies,
  'transactor' | 'runtimes' | 'agentClient' | 'checkouts' | 'usedUpBudgetPeriodOf' | 'devLoopPollMilliseconds'
>
type LoopJob = { workspaceId: WorkspaceId; loopId: MessageId }
type ChecksJob = LoopJob & { checksRunId: string }
type ChecksRun = { state?: string; id?: string | null; results?: CheckResult[] }

const chatOf = ({ card }: Loop): AgentChat => ({ workspaceId: card.workspaceId, chatId: card.chatId })
const checksPollOf = ({ devLoopPollMilliseconds }: Dependencies) => devLoopPollMilliseconds ?? checksPollMilliseconds
const ciPollOf = ({ devLoopPollMilliseconds }: Dependencies) => devLoopPollMilliseconds ?? ciPollMilliseconds

const endLoop = async (unitOfWork: UnitOfWork, loop: Loop, step: DevLoopStep) => {
  await saveLoop(unitOfWork, loop, step)
  if (step.outcome) await appendNotice(unitOfWork, await unitOfWork.messages.get(step.lastPromptId), step.outcome)
}

const postLoopPrompt = async (
  unitOfWork: UnitOfWork,
  loop: Loop,
  step: DevLoopStep,
  text: string,
  phase: DevLoopPromptStep['phase'],
) => {
  const prompt = newMessage({
    id: messageId(crypto.randomUUID()),
    workspaceId: loop.card.workspaceId,
    chatId: loop.card.chatId,
    kind: 'member',
    authorId: loop.ownerId,
    body: MessageBody(text),
    step: { type: 'dev_loop_prompt', loopId: loop.card.id, phase },
    createdAt: new Date(),
    replyToId: null,
  })
  await unitOfWork.messages.record({
    type: 'message.posted',
    actor: systemActor(devLoopActor, loop.ownerId),
    message: prompt,
  })
  await saveLoop(unitOfWork, loop, { ...step, lastPromptId: prompt.id })
  await unitOfWork.agentJobs.prompt(prompt)
}

const moveOn = async (unitOfWork: UnitOfWork, loop: Loop, step: DevLoopStep, position: number) => {
  await saveLoop(unitOfWork, loop, runningAt(step, position))
  await unitOfWork.devLoop.enqueue(devLoopJobTypes.run, { loopId: loop.card.id })
}

const sendBack = (unitOfWork: UnitOfWork, loop: Loop, failing: number[], promptOf: (rounds: number[]) => string) => {
  const { rounds, kind, name, limit } = failedAt(loop.step, failing)
  const step = withOutcomes(
    { ...loop.step, rounds, next: null },
    failing.map((index) => [index, 'failed']),
  )
  const phase = loop.step.pipeline[failing[0] ?? 0]?.kind ?? 'command'
  if (kind === 'stop') return endLoop(unitOfWork, loop, stopped(step, stopOutcomeOf(name)))
  if (kind === 'reconsider')
    return postLoopPrompt(
      unitOfWork,
      loop,
      { ...step, state: 'handing_off', outcome: handOffOutcomeOf(name, limit) },
      reconsiderPromptOf(name, limit),
      phase,
    )
  return postLoopPrompt(unitOfWork, loop, { ...step, state: 'working' }, promptOf(rounds), phase)
}

const lockedLoopOf = async (unitOfWork: UnitOfWork, loopId: MessageId) => {
  const card = await unitOfWork.messages.find(loopId)
  if (!card) return undefined
  await unitOfWork.agentTurns.lock(card.chatId)
  return loopOf(await unitOfWork.messages.find(loopId))
}

const limitOrBudgetOutcomeOf = async ({ usedUpBudgetPeriodOf }: Dependencies, unitOfWork: UnitOfWork, loop: Loop) => {
  const chat = await unitOfWork.chats.get(loop.card.chatId)
  const costMicros = chat.localSession
    ? null
    : await unitOfWork.devLoop.costSince(loop.card.chatId, loop.step.startedAt)
  const limit = limitOutcomeOf(loop.step, Date.now(), costMicros)
  if (limit) return limit
  const usedUpPeriod = chat.localSession ? null : await usedUpBudgetPeriodOf?.(loop.card.workspaceId, loop.ownerId)
  if (!usedUpPeriod) return undefined
  return budgetUsedUpOutcomeOf(usedUpPeriod, await unitOfWork.members.displayNameOf(loop.ownerId))
}

const withLoop = <Result>(
  dependencies: Dependencies,
  { loopId }: LoopJob,
  states: DevLoopStep['state'][],
  work: (unitOfWork: UnitOfWork, loop: Loop) => Promise<Result>,
) =>
  dependencies.transactor.run(async (unitOfWork) => {
    const loop = await lockedLoopOf(unitOfWork, loopId)
    if (!loop || !states.includes(loop.step.state)) return undefined
    const settings = await unitOfWork.devLoop.settings()
    const outcome = rulesOf(settings, loop.step.repository).isOn
      ? await limitOrBudgetOutcomeOf(dependencies, unitOfWork, loop)
      : turnedOffOutcome
    if (outcome) {
      await endLoop(unitOfWork, loop, stopped(loop.step, outcome))
      return undefined
    }
    return work(unitOfWork, loop)
  })

const withPlannedStep = <Result>(
  dependencies: Dependencies,
  job: LoopJob,
  planned: Loop,
  work: (unitOfWork: UnitOfWork, loop: Loop) => Promise<Result>,
) =>
  withLoop(dependencies, job, [planned.step.state], async (unitOfWork, current) =>
    isSameStep(current.step, planned.step) ? work(unitOfWork, current) : undefined,
  )

const loopIn = (dependencies: Dependencies, job: LoopJob) =>
  dependencies.transactor.run(async ({ messages }) => loopOf(await messages.find(job.loopId)))

const endpointOfLoop = ({ runtimes }: Dependencies, loop: Loop) => runtimes.endpointOf(chatOf(loop))

const headOf = async ({ transactor, agentClient }: Dependencies, loop: Loop, endpoint: AgentEndpoint | undefined) => {
  if (!endpoint) return null
  const { baseBranch } = await transactor.run(({ chats }) => chats.get(loop.card.chatId))
  const status = await agentClient
    .readWorkspace(endpoint, agentWorkspacePathOf('status', '', baseBranch ?? ''))
    .catch(() => undefined)
  return runtimeHeadsOf(status)[0] ?? null
}

export const continueLoopAfterTurn = (dependencies: Dependencies, job: LoopJob & { promptId: MessageId }) =>
  withLoop(dependencies, job, ['working', 'reviewing', 'handing_off'], async (unitOfWork, loop) => {
    const { step } = loop
    if (step.lastPromptId !== job.promptId) return undefined
    if (step.state === 'handing_off') return endLoop(unitOfWork, loop, stopped(step, step.outcome ?? pausedOutcome))
    if (step.state === 'working' && step.next === 'run') return moveOn(unitOfWork, loop, restarted(step), 0)
    if (step.state === 'reviewing' && step.next === 'review_verdict') {
      const { findings, reopened, introduced } = reviewVerdictOf(step)
      const reviewed = {
        ...step,
        findings,
        reviewedHead: step.checkedHead,
        reportedFindings: null,
        reportedUnresolved: null,
      }
      if (reopened.length + introduced.length === 0)
        return moveOn(unitOfWork, loop, withOutcomes(reviewed, [[step.position, 'passed']]), step.position + 1)
      return sendBack(unitOfWork, { ...loop, step: reviewed }, [step.position], (rounds) =>
        reviewFixPromptOf({ reopened, introduced }, rounds[step.position] ?? 1, failedAt(step, [step.position]).limit),
      )
    }
    const hasRun = await unitOfWork.agentTurns.hasReply(step.lastPromptId)
    return endLoop(unitOfWork, loop, stopped(step, hasRun ? pausedOutcome : notRunOutcome))
  })

const startCommands = async (dependencies: Dependencies, job: LoopJob, loop: Loop, group: number[]) => {
  const endpoint = await endpointOfLoop(dependencies, loop)
  const checks = group.flatMap((index) => {
    const config = loop.step.pipeline[index]
    return config?.kind === 'command'
      ? [{ name: config.name, command: config.command, timeout_minutes: config.timeoutMinutes }]
      : []
  })
  const runId = crypto.randomUUID()
  const started = endpoint
    ? await dependencies.agentClient
        .actOnWorkspace(endpoint, 'checks', { checks, run_id: runId })
        .catch(() => ({ failure: 'The runtime could not start the checks: over to you' }))
    : { failure: 'The runtime stopped before the checks ran: over to you' }
  if ('failure' in started)
    return withPlannedStep(dependencies, job, loop, (unitOfWork, current) =>
      endLoop(unitOfWork, current, stopped(current.step, String(started.failure))),
    )
  if ((started as ChecksRun).id !== runId) return keepPolling(dependencies, job, loop, checksPollOf(dependencies))
  return withPlannedStep(dependencies, job, loop, async (unitOfWork, current) => {
    await saveLoop(unitOfWork, current, { ...current.step, checksRunId: runId })
    await unitOfWork.devLoop.enqueue(
      devLoopJobTypes.pollChecks,
      { loopId: job.loopId, checksRunId: runId },
      checksPollOf(dependencies),
    )
  })
}

const ciRunsOf = async ({ checkouts }: Dependencies, loop: Loop) =>
  checkouts && loop.step.pullRequestNumber !== null
    ? checkouts.checkRunsOf(chatOf(loop), loop.step.pullRequestNumber)
    : undefined

const isOpenPullRequestConflicting = async ({ transactor, checkouts }: Dependencies, loop: Loop) => {
  const card = await transactor.run(({ messages }) => messages.pullRequestCard(loop.card.chatId))
  const pullRequest = card?.step?.type === 'pull_request' && isOpenPullRequest(card.step) ? card.step : undefined
  if (!checkouts || !pullRequest) return false
  const checks = await checkouts.checkRunsOf(chatOf(loop), pullRequest.number).catch(() => undefined)
  return checks?.isConflicting === true
}

const updateFromBase = (dependencies: Dependencies, loop: Loop, isLastAttempt: boolean) =>
  runGitAction(dependencies, { chat: chatOf(loop), memberId: loop.ownerId, action: 'update' }).catch((error: unknown) =>
    updateFailureOf(error, isLastAttempt),
  )

const resolveConflict = async (dependencies: Dependencies, job: LoopJob, loop: Loop, isLastAttempt: boolean) => {
  const isStillWaiting = await withLoop(
    dependencies,
    job,
    ['waiting_for_ci'],
    async (_, current) => current.step.pushedHead === loop.step.pushedHead,
  )
  if (!isStillWaiting) return undefined
  const updated = await updateFromBase(dependencies, loop, isLastAttempt)
  const head = updated.isRefused ? null : await headOf(dependencies, loop, await endpointOfLoop(dependencies, loop))
  return withLoop(dependencies, job, ['waiting_for_ci'], async (unitOfWork, current) => {
    if (current.step.pushedHead !== loop.step.pushedHead) return undefined
    const baseBranch = (await unitOfWork.chats.get(current.card.chatId)).baseBranch ?? ''
    const { conflicts } = updated
    if (!conflicts) {
      if (!updated.isRefused && head === null)
        return endLoop(unitOfWork, current, stopped(current.step, unreadHeadOutcomeOf(updated.text)))
      if (!updated.isRefused && head !== current.step.pushedHead)
        return moveOn(unitOfWork, current, restarted(current.step), 0)
      return endLoop(unitOfWork, current, stopped(current.step, notUpdatedOutcomeOf(baseBranch, updated.text)))
    }
    const ci = current.step.pipeline.findIndex((config) => config.kind === 'ci')
    const { kind, limit } = failedAt(current.step, [ci])
    if (ci === -1 || kind === 'stop')
      return endLoop(unitOfWork, current, stopped(current.step, conflictOutcomeOf(baseBranch, conflicts)))
    return sendBack(unitOfWork, current, [ci], (rounds) =>
      conflictFixPromptOf(baseBranch, conflicts, rounds[ci] ?? 1, limit),
    )
  })
}

const publish = async (dependencies: Dependencies, job: LoopJob, loop: Loop) => {
  const head = await headOf(dependencies, loop, await endpointOfLoop(dependencies, loop))
  if (head !== null && loop.step.checkedHead !== null && head !== loop.step.checkedHead)
    return withPlannedStep(dependencies, job, loop, (unitOfWork, current) =>
      moveOn(unitOfWork, current, restarted(current.step), 0),
    )
  const isStillPublishing = await withPlannedStep(dependencies, job, loop, async () => true)
  if (!isStillPublishing) return undefined
  const published = await publishBranch(dependencies, {
    chat: chatOf(loop),
    actor: systemActor(devLoopActor, loop.ownerId),
    action: 'pull_request',
    draft: loop.step.summary,
  })
  const isConflicting = published.isRefused && (await isOpenPullRequestConflicting(dependencies, loop))
  return withPlannedStep(dependencies, job, loop, async (unitOfWork, current) => {
    if (isConflicting) {
      const baseBranch = (await unitOfWork.chats.get(current.card.chatId)).baseBranch ?? ''
      return endLoop(unitOfWork, current, stopped(current.step, refusedPushOutcomeOf(baseBranch, published.text)))
    }
    if (published.isRefused) return endLoop(unitOfWork, current, stopped(current.step, published.text))
    const card = await unitOfWork.messages.pullRequestCard(current.card.chatId)
    const pullRequest = card?.step?.type === 'pull_request' ? card.step : undefined
    const step = withOutcomes(
      {
        ...current.step,
        pullRequestNumber: pullRequest?.number ?? null,
        pushedHead: published.head ?? pullRequest?.headSha ?? null,
        publishedAt: Date.now(),
      },
      [[current.step.position, 'passed']],
    )
    return moveOn(unitOfWork, current, step, current.step.position + 1)
  })
}

export const stopLoopAfterLastFailure = <Result>(
  dependencies: Dependencies,
  job: LoopJob,
  isLastAttempt: boolean,
  work: () => Promise<Result>,
) =>
  work().catch(async (error: unknown) => {
    if (isLastAttempt)
      await withLoop(dependencies, job, ['running', 'waiting_for_ci'], (unitOfWork, loop) =>
        endLoop(unitOfWork, loop, stopped(loop.step, failedJobOutcome)),
      )
    throw error
  })

export const runLoop = async (dependencies: Dependencies, job: LoopJob | ChecksJob) => {
  const loop = await loopIn(dependencies, job)
  if (loop?.step.state !== 'running') return undefined
  if (isPolledByAnotherJob(loop.step, 'checksRunId' in job ? job.checksRunId : null)) return undefined
  const { position, pipeline } = loop.step
  const config = pipeline[position]
  if (position === 0 && loop.step.checkedHead === null) {
    const head = await headOf(dependencies, loop, await endpointOfLoop(dependencies, loop))
    if (head !== null)
      return withPlannedStep(dependencies, job, loop, (unitOfWork, current) =>
        moveOn(unitOfWork, current, { ...current.step, checkedHead: head }, 0),
      )
  }
  if (!config)
    return withPlannedStep(dependencies, job, loop, (unitOfWork, current) =>
      endLoop(unitOfWork, current, finished(current.step, readyOutcomeOf(current.step))),
    )
  if (config.kind === 'command') return startCommands(dependencies, job, loop, commandGroupAt(pipeline, position))
  if (config.kind === 'pull_request') return publish(dependencies, job, loop)
  return withPlannedStep(dependencies, job, loop, async (unitOfWork, current) => {
    if (config.kind === 'ci' && current.step.pullRequestNumber === null)
      return endLoop(unitOfWork, current, finished(current.step, readyOutcomeOf(current.step)))
    if (config.kind === 'ci') {
      await saveLoop(unitOfWork, current, { ...current.step, state: 'waiting_for_ci' })
      return unitOfWork.devLoop.enqueue(devLoopJobTypes.ci, { loopId: current.card.id }, ciPollOf(dependencies))
    }
    const { baseBranch } = await unitOfWork.chats.get(current.card.chatId)
    const reviewing = {
      ...current.step,
      state: 'reviewing' as const,
      next: null,
      reportedFindings: null,
      reportedUnresolved: null,
    }
    return postLoopPrompt(
      unitOfWork,
      { ...current, step: reviewing },
      reviewing,
      reviewRequestOf(reviewing, baseBranch ?? ''),
      'review_request',
    )
  })
}

const withPolledRun = <Result>(
  dependencies: Dependencies,
  job: ChecksJob,
  work: (unitOfWork: UnitOfWork, loop: Loop) => Promise<Result>,
) =>
  withLoop(dependencies, job, ['running'], async (unitOfWork, loop) =>
    loop.step.checksRunId === job.checksRunId ? work(unitOfWork, loop) : undefined,
  )

const judgeCommands = (dependencies: Dependencies, job: ChecksJob, results: CheckResult[], head: string | null) =>
  withPolledRun(dependencies, job, async (unitOfWork, loop) => {
    const { checkedHead } = loop.step
    if (head !== null && checkedHead !== null && head !== checkedHead)
      return moveOn(unitOfWork, loop, restarted(loop.step), 0)
    const group = commandGroupAt(loop.step.pipeline, loop.step.position)
    const failing = group.filter((_, offset) => results[offset]?.exitCode !== 0)
    const step = {
      ...loop.step,
      checksRunId: null,
      ...(checkedHead === null && head !== null && { checkedHead: head }),
    }
    const passing = group.filter((index) => !failing.includes(index))
    const judged = withOutcomes(
      step,
      passing.map((index) => [index, 'passed']),
    )
    if (failing.length === 0) return moveOn(unitOfWork, loop, judged, (group.at(-1) ?? loop.step.position) + 1)
    return sendBack(unitOfWork, { ...loop, step: judged }, failing, (rounds) =>
      checksFixPromptOf(
        results,
        new Map(
          failing.map((index) => {
            const config = judged.pipeline[index]
            return [
              config ? stepNameOf(config) : '',
              { round: rounds[index] ?? 1, limit: config && 'fixes' in config ? config.fixes : 0 },
            ]
          }),
        ),
      ),
    )
  })

const keepPolling = (dependencies: Dependencies, job: LoopJob, planned: Loop, every: number) =>
  withPlannedStep(dependencies, job, planned, async () => ({ retryInMilliseconds: every }))

const recordFinishedChecks = (dependencies: Dependencies, job: ChecksJob, run: ChecksRun | undefined) =>
  withPolledRun(dependencies, job, async (unitOfWork, loop) => {
    const checked = run?.id === job.checksRunId ? withFinishedChecks(loop.step, run.results ?? []) : undefined
    if (checked) await saveLoop(unitOfWork, loop, checked)
    return { retryInMilliseconds: checksPollOf(dependencies) }
  })

export const pollLoopChecks = async (dependencies: Dependencies, job: ChecksJob) => {
  const loop = await loopIn(dependencies, job)
  if (loop?.step.state !== 'running' || loop.step.checksRunId !== job.checksRunId) return undefined
  const endpoint = await endpointOfLoop(dependencies, loop)
  if (!endpoint)
    return withPolledRun(dependencies, job, (unitOfWork, current) =>
      endLoop(unitOfWork, current, stopped(current.step, 'The checks stopped when the runtime stopped: over to you')),
    )
  const run = (await dependencies.agentClient
    .readWorkspace(endpoint, '/api/workspace/checks')
    .catch(() => undefined)) as ChecksRun | undefined
  if (run?.state === 'idle')
    return withPolledRun(dependencies, job, (unitOfWork, current) =>
      endLoop(unitOfWork, current, stopped(current.step, 'The checks stopped when the runtime restarted: over to you')),
    )
  if (run && run.id !== job.checksRunId) return runLoop(dependencies, job)
  if (run?.state !== 'finished') return recordFinishedChecks(dependencies, job, run)
  await judgeCommands(dependencies, job, run.results ?? [], await headOf(dependencies, loop, endpoint))
  return undefined
}

export const judgeLoopCi = async (dependencies: Dependencies, job: LoopJob, isLastAttempt: boolean) => {
  const loop = await loopIn(dependencies, job)
  if (loop?.step.state !== 'waiting_for_ci') return undefined
  const checks = await ciRunsOf(dependencies, loop).catch(() => undefined)
  const isCurrent = checks !== undefined && checks.headSha === loop.step.pushedHead
  if (isCurrent && checks.isConflicting) return resolveConflict(dependencies, job, loop, isLastAttempt)
  const verdict = isCurrent ? ciVerdictOf(checks.runs) : 'pending'
  const isQuiet = verdict === 'none' && Date.now() - (loop.step.publishedAt ?? 0) >= ciQuietMilliseconds
  const text = checks && checkRunsTextOf(loop.step.pullRequestNumber ?? 0, checks)
  return withLoop(dependencies, job, ['waiting_for_ci'], async (unitOfWork, current) => {
    const { position } = current.step
    if (current.step.pushedHead !== loop.step.pushedHead) return undefined
    if (verdict === 'passing')
      return moveOn(unitOfWork, current, withOutcomes(current.step, [[position, 'passed']]), position + 1)
    if (isQuiet)
      return endLoop(unitOfWork, current, finished(current.step, noCiOutcomeOf(ciQuietMilliseconds / 60_000)))
    if (verdict === 'failing' && text)
      return sendBack(unitOfWork, current, [position], (rounds) =>
        ciFixPromptOf(text, rounds[position] ?? 1, failedAt(current.step, [position]).limit),
      )
    return { retryInMilliseconds: ciPollOf(dependencies) }
  })
}

const postContinuedLoop = async (
  unitOfWork: UnitOfWork,
  loop: Loop,
  { rules, continuation, text }: { rules: DevLoopRules; continuation: number; text: string },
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
    step: { type: 'dev_loop_prompt', loopId: cardId, phase: afterMergePhase },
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
      step: continuedLoop(promptId, Date.now(), loop.step.repository, rules, continuation),
      createdAt: new Date(),
      replyToId: null,
    }),
  })
  await unitOfWork.agentJobs.prompt(prompt)
}

export const continueLoopAfterMerge = (
  { transactor, usedUpBudgetPeriodOf }: Dependencies,
  { loopId, mergedNumber }: LoopJob & { mergedNumber: number },
) =>
  transactor.run(async (unitOfWork) => {
    const loop = await lockedLoopOf(unitOfWork, loopId)
    if (!loop?.step.remaining || !isContinuedAfterMerge(loop.step, mergedNumber)) return
    if ((await unitOfWork.messages.devLoopCard(loop.card.chatId))?.id !== loop.card.id) return
    const chat = await unitOfWork.chats.get(loop.card.chatId)
    if (chat.isOwnerRemoved || chat.archived || !chat.baseBranch) return
    if (isActiveLoop(loop.step)) await endLoop(unitOfWork, loop, finished(loop.step, mergedOutcomeOf(mergedNumber)))
    const rules = rulesOf(await unitOfWork.devLoop.settings(), loop.step.repository)
    const continuations = continuationsOf(rules)
    if (!rules.isOn || continuations === 0) return
    const lastPrompt = await unitOfWork.messages.get(loop.step.lastPromptId)
    const continuation = continuationOf(loop.step) + 1
    if (continuation > continuations)
      return appendNotice(unitOfWork, lastPrompt, continuationsUsedOutcomeOf(continuations))
    const usedUpPeriod = chat.localSession ? null : await usedUpBudgetPeriodOf?.(loop.card.workspaceId, loop.ownerId)
    if (usedUpPeriod)
      return appendNotice(
        unitOfWork,
        lastPrompt,
        budgetUsedUpOutcomeOf(usedUpPeriod, await unitOfWork.members.displayNameOf(loop.ownerId)),
      )
    return postContinuedLoop(unitOfWork, loop, {
      rules,
      continuation,
      text: afterMergePromptOf(mergedNumber, chat.baseBranch, loop.step.remaining),
    })
  })
