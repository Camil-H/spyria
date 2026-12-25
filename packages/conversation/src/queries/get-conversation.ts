import {
  type ChatRow,
  chatParticipantsIn,
  chatPermissionsIn,
  chatTitleIn,
  inChat,
  type MessageRow,
  memberNamesIn,
  ownedBy,
  participantIn,
  type RuntimeOriginRow,
  type Snapshot,
  workspaceConnectionsIn,
  workspacePermissionsIn,
} from '@spyria/db'
import {
  type ChatId,
  can,
  harnessIds,
  hasAccessAt,
  isDirectChat,
  type MemberId,
  type MessageId,
  messageId,
  takesRuntimeWork,
  type WorkspaceId,
} from '@spyria/kernel'
import { isRunningSetupStep, stoppedByPrefix } from '../domain/agent-events.ts'
import type { AgentStep, StoredStep, ThoughtStep } from '../domain/agent-steps.ts'
import { toolServerNamerOf } from '../domain/agent-steps.ts'
import type { Attachment } from '../domain/attachments.ts'
import { stillRunningOf, taskReportOf } from '../domain/delegation.ts'
import { type DevLoopStep, isActiveLoop, isDevLoopPrompt, movedCardLabelOf } from '../domain/dev-loop.ts'
import { isInChatFlow } from '../domain/history.ts'
import { authorNameOf, isAgentActivity, isChangeableBy, isFrozen, quotableKinds } from '../domain/message.ts'
import { isOnBranch, type PullRequestStep } from '../domain/pull-requests.ts'
import { isQueuedPrompt } from '../domain/queued-prompts.ts'
import { type RunsOn, runsOnOf } from '../domain/session-routing.ts'
import { conversationChatIn } from './conversation-chat.ts'

export type ConversationMessage = Readonly<{
  id: MessageId
  kind: 'member' | 'agent' | 'step' | 'notice'
  authorName: string
  authorAvatar: string | null
  authorMemberId: MemberId | null
  createdAt: Date
  body: string
  attachments: readonly Attachment[]
  step: AgentStep | null
  replyToId: MessageId | null
  isOriginalHidden: boolean
  isOnViewersPrompt: boolean
  canEdit: boolean
  isQueued: boolean
  isDeleted: boolean
  isEdited: boolean
  isRunning: boolean
  isStreamed?: true
  canReply: boolean
  canQuote: boolean
  quote: Readonly<{
    id: MessageId
    original: Readonly<{ authorName: string; body: string; isDeleted: boolean }> | null
  }> | null
  thread: Readonly<{ replies: readonly ConversationMessage[]; newCount: number }> | null
  runtimes: readonly RuntimeLink[]
  answeredByName?: string
  delegation?: Readonly<{
    id: string
    modelName: string
    steps: readonly ConversationMessage[]
    durationMilliseconds: number | null
    status: 'running' | 'finished' | 'failed' | 'stopped'
    result: string | null
    fallback?: string
    live?: Readonly<{ text: string; isReasoning: boolean }>
  }>
}>

type RuntimeLink = Readonly<{ chatId: ChatId; startedByName: string; name: string | null }>

export type ConversationItem =
  | Readonly<{ type: 'message'; message: ConversationMessage }>
  | Readonly<{
      type: 'fold'
      id: string
      promptId: MessageId
      label: string
      leadIn: ConversationMessage | null
      items: readonly ConversationItem[]
    }>

export type Conversation = Readonly<{
  title: string
  isDirect: boolean
  hasHiddenHistory: boolean
  hasExpiredHistory: boolean
  type: ChatRow['type']
  model: string | null
  reasoningEffort: ChatRow['reasoningEffort']
  subagentPolicy: ChatRow['subagentPolicy']
  harness: ChatRow['harness']
  localSession: boolean
  needsLlmKey: boolean
  context: Readonly<{ tokens: number; window: number | null }> | null
  runsOn: RunsOn | null
  isOwner: boolean
  isFrozen: boolean
  canPost: boolean
  canJoin: boolean
  isShared: boolean
  canConfigure: boolean
  runsOnChoices: readonly RunsOn[] | null
  gitBranch: string | null
  baseBranch: string | null
  repository: string | null
  pullRequest: Readonly<Pick<PullRequestStep, 'number' | 'state' | 'url'>> | null
  ownerName: string
  origin: Readonly<{ chatId: ChatId; name: string; type: 'channel' | 'runtime' }> | null
  isAgentWorking: boolean
  isSettingUp: boolean
  activeTurnId: MessageId | null
  isReadMarkerBehind: boolean
  messages: readonly ConversationMessage[]
  items: readonly ConversationItem[]
  activeDevLoop: DevLoopStep | null
  latestDevLoopId: string | null
}>

export const durationLabelOf = (milliseconds: number) => {
  const seconds = milliseconds / 1000
  if (seconds < 10) return `${Number(seconds.toFixed(1))}s`
  if (seconds < 60) return `${Math.round(seconds)}s`
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`
}

const withThoughtsApart = (message: ConversationMessage): ConversationMessage[] => {
  const stored = message.step as StoredStep | null
  const isAnswer = message.kind === 'agent'
  const thought = isAnswer ? (stored as ThoughtStep | null) : stored?.thought
  if (!stored || !thought) return [message]
  const { thought: _, ...step } = stored
  return [
    {
      ...message,
      kind: 'step',
      id: messageId(`${message.id}-thought`),
      step: { ...thought, ...(stored.delegation && { delegation: stored.delegation }) } as AgentStep,
    },
    { ...message, step: isAnswer ? null : (step as AgentStep) },
  ]
}

const delegationOf = (message: ConversationMessage) => (message.step as StoredStep | null)?.delegation
const routerArgumentsOf = (message: ConversationMessage, name: 'delegate' | 'await_task' | 'check_task') => {
  if (message.step?.type !== 'tool' || message.step.name !== name) return undefined
  try {
    return JSON.parse(message.step.arguments) as { task?: unknown; taskId?: unknown }
  } catch {
    return undefined
  }
}

const withDelegationsGrouped = (replies: readonly ConversationMessage[], isStopped: boolean) => {
  const replyById = new Map<string, ConversationMessage>(replies.map((reply) => [reply.id, reply]))
  const delegateActionsByTask = Map.groupBy(
    replies.filter((reply) => routerArgumentsOf(reply, 'delegate')?.task !== undefined),
    (reply) => routerArgumentsOf(reply, 'delegate')?.task,
  )
  const resumesByTaskId = Map.groupBy(
    replies.filter((reply) => routerArgumentsOf(reply, 'await_task') ?? routerArgumentsOf(reply, 'check_task')),
    (reply) => (routerArgumentsOf(reply, 'await_task') ?? routerArgumentsOf(reply, 'check_task'))?.taskId,
  )
  const groupsByHostId = new Map<MessageId, ConversationMessage>()
  const resumeIds = new Set<MessageId>()
  for (const steps of Map.groupBy(replies, (reply) => delegationOf(reply)?.id).values()) {
    const firstStep = steps[0]
    const delegation = firstStep && delegationOf(firstStep)
    if (!delegation) continue
    const host: ConversationMessage = replyById.get(delegation.id) ??
      delegateActionsByTask.get(delegation.task)?.shift() ?? {
        ...firstStep,
        step: { type: 'tool', name: 'delegate', arguments: '', result: firstStep.isRunning ? null : '' },
      }
    const resumes = resumesByTaskId.get(delegation.id) ?? []
    for (const resume of resumes) resumeIds.add(resume.id)
    const reportOf = ({ step }: ConversationMessage) =>
      step?.type === 'tool' && step.name === 'check_task' ? taskReportOf(delegation.id, step.result) : undefined
    const answers = resumes.filter((resume) => !reportOf(resume))
    const isCancelled = resumes.some((resume) => reportOf(resume) === 'cancelled')
    const lastStep = [host, ...answers].at(-1)?.step
    const answered = lastStep?.type === 'tool' ? lastStep.result : null
    const result = answered === stillRunningOf(delegation.id) ? null : answered
    const isError = lastStep?.type === 'tool' && lastStep.isError === true
    const status =
      result === null
        ? host.isRunning && !isCancelled
          ? 'running'
          : 'stopped'
        : isError
          ? isStopped
            ? 'stopped'
            : 'failed'
          : 'finished'
    const times = [host, ...steps, ...resumes].map((message) => message.createdAt.getTime())
    groupsByHostId.set(host.id, {
      ...host,
      delegation: {
        id: delegation.id,
        modelName: delegation.modelName,
        steps,
        durationMilliseconds: result === null ? null : Math.max(...times) - Math.min(...times),
        status,
        result,
        ...(delegation.fallback && { fallback: delegation.fallback }),
      },
    })
  }
  return replies.flatMap((reply) => {
    const group = groupsByHostId.get(reply.id)
    return group ? [group] : delegationOf(reply) || resumeIds.has(reply.id) ? [] : [reply]
  })
}

const isStepInProgress = (message: ConversationMessage) =>
  message.isRunning &&
  (message.delegation
    ? message.delegation.status === 'running'
    : (message.step?.type === 'command' && message.step.exitCode === null) ||
      (message.step?.type === 'tool' && message.step.result === null))

const isFoldBoundary = (reply: ConversationMessage) =>
  (reply.kind !== 'step' && reply.kind !== 'agent') || reply.step?.type === 'question' || reply.step?.type === 'error'

const leadInMaxLength = 80
const isShortLine = (body: string) => body.trim() !== '' && body.length <= leadInMaxLength && !body.includes('\n')

type Segment = {
  head?: ConversationMessage
  headThought?: ConversationMessage
  replies: ConversationMessage[]
  endsAt: Date | null
}

const segmentsOf = (replies: readonly ConversationMessage[], turnEndsAt: Date | null) => {
  const segments: Segment[] = [{ replies: [], endsAt: turnEndsAt }]
  for (const reply of replies) {
    const current = segments.at(-1) as Segment
    if (reply.kind === 'step' && !isFoldBoundary(reply)) current.replies.push(reply)
    else {
      const headThought =
        reply.kind === 'agent' && current.replies.at(-1)?.id === `${reply.id}-thought`
          ? current.replies.pop()
          : undefined
      current.endsAt = reply.createdAt
      segments.push({
        ...(reply.kind === 'agent' && { head: reply }),
        ...(headThought && { headThought }),
        replies: [],
        endsAt: turnEndsAt,
      })
    }
  }
  return segments
}

const messageItemOf = (message: ConversationMessage) => ({ type: 'message', message }) as const

const workedLabelOf = (startsAt: Date, endsAt: Date | null, stepCount: number) =>
  endsAt
    ? `Worked for ${durationLabelOf(endsAt.getTime() - startsAt.getTime())} · ${stepCount} steps`
    : `Working · ${stepCount} steps`

const foldOf = (id: string, promptId: MessageId, { head, headThought, replies, endsAt }: Segment) => {
  const thoughtsOfRunningSteps = new Set(replies.filter(isStepInProgress).map((reply) => `${reply.id}-thought`))
  const finishedSteps = replies.filter((reply) => !isStepInProgress(reply) && !thoughtsOfRunningSteps.has(reply.id))
  const firstStep = finishedSteps[0]
  if (!firstStep || finishedSteps.length < 2) return undefined
  const leadIn = head && replies[0] === firstStep && isShortLine(head.body) ? head : undefined
  const steps = leadIn && headThought ? [headThought, ...finishedSteps] : finishedSteps
  const label = workedLabelOf((leadIn ?? firstStep).createdAt, endsAt, steps.length)
  const fold = {
    type: 'fold',
    id,
    promptId,
    label,
    leadIn: leadIn ?? null,
    items: steps.map(messageItemOf),
  } as const
  return { fold, covered: leadIn ? [leadIn, ...steps] : steps }
}

type Entry = Readonly<{ anchorId: MessageId; item: ConversationItem }>

const stepCountOf = (item: ConversationItem): number =>
  item.type === 'fold'
    ? item.items.reduce((count, inner) => count + stepCountOf(inner), 0)
    : Number(item.message.kind === 'step')

const firstMessageOf = (item: ConversationItem): ConversationMessage =>
  item.type === 'fold' ? (item.leadIn ?? firstMessageOf(item.items[0] as ConversationItem)) : item.message

const workedFoldsOf = (promptId: MessageId, entries: readonly Entry[], answerIndex: number, turnEndsAt: Date) => {
  const spans: Entry[][] = [[]]
  for (const entry of answerIndex === -1 ? entries : entries.slice(0, answerIndex)) {
    if (entry.item.type === 'message' && isFoldBoundary(entry.item.message)) spans.push([])
    else (spans.at(-1) as Entry[]).push(entry)
  }
  return spans.flatMap((span, index) => {
    const stepCount = span.reduce((count, { item }) => count + stepCountOf(item), 0)
    const first = span[0]
    const last = span.at(-1)
    if (!first || !last || span.length < 2 || stepCount < 2) return []
    const next = entries[entries.indexOf(last) + 1]
    const endsAt = next ? firstMessageOf(next.item).createdAt : turnEndsAt
    const label = workedLabelOf(firstMessageOf(first.item).createdAt, endsAt, stepCount)
    const items = span.map(({ item }) => item)
    return [
      {
        span,
        fold: { type: 'fold', id: `${promptId}:turn:${index}`, promptId, label, leadIn: null, items } as const,
      },
    ]
  })
}

const turnItemsOf = (messages: readonly ConversationMessage[]): ConversationItem[] => {
  const repliesByPrompt = Map.groupBy(
    messages.filter((message) => message.replyToId !== null),
    (message) => message.replyToId as MessageId,
  )
  const itemsById = new Map<MessageId, ConversationItem[]>()
  for (const [promptId, turnReplies] of repliesByPrompt) {
    const isStopped = turnReplies.some((reply) => reply.kind === 'notice' && reply.body.startsWith(stoppedByPrefix))
    const groupedReplies = withDelegationsGrouped(turnReplies, isStopped)
    const replies = groupedReplies.filter((reply) => !(isStopped && reply.step?.type === 'error'))
    for (const reply of turnReplies) if (reply.kind === 'step') itemsById.set(reply.id, [])
    for (const reply of replies) itemsById.set(reply.id, [messageItemOf(reply)])
    const isWorking = turnReplies.some((reply) => reply.isRunning)
    const turnEndsAt = isWorking ? null : (replies.at(-1)?.createdAt ?? null)
    segmentsOf(groupedReplies, turnEndsAt).forEach((segment, index) => {
      const folded = foldOf(`${promptId}:${index}`, promptId, segment)
      if (!folded) return
      for (const message of folded.covered) itemsById.set(message.id, [])
      itemsById.set(folded.covered[0]?.id as MessageId, [folded.fold])
    })
    if (!turnEndsAt) continue
    const entries = groupedReplies.flatMap((reply) =>
      (itemsById.get(reply.id) ?? []).map((item) => ({ anchorId: reply.id, item })),
    )
    const latestText = replies.findLast((reply) => reply.kind === 'agent')
    const answerIndex = entries.findIndex((entry) => entry.anchorId === latestText?.id)
    for (const { span, fold } of workedFoldsOf(promptId, entries, answerIndex, turnEndsAt)) {
      for (const { anchorId } of span) itemsById.set(anchorId, [])
      itemsById.set((span[0] as Entry).anchorId, [fold])
    }
  }
  return messages.flatMap((message) => itemsById.get(message.id) ?? [messageItemOf(message)])
}

const isWorkOfTurn = (promptId: MessageId) => (item: ConversationItem) =>
  item.type === 'fold'
    ? item.promptId === promptId
    : item.message.kind !== 'notice' && (item.message.id === promptId || item.message.replyToId === promptId)

const withLoopCardAfterItsRound = (items: readonly ConversationItem[], card: ConversationMessage) => {
  if (card.step?.type !== 'dev_loop' || card.step.round < 2) return items
  const cardIndex = items.findIndex((item) => item.type === 'message' && item.message.id === card.id)
  const roundEnd = items.findLastIndex(isWorkOfTurn(card.step.roundPromptId))
  if (cardIndex === -1 || roundEnd <= cardIndex) return items
  const marker: ConversationMessage = {
    ...card,
    id: messageId(`${card.id}-round`),
    kind: 'notice',
    body: movedCardLabelOf(card.step),
    step: null,
  }
  return [
    ...items.slice(0, cardIndex),
    { type: 'message' as const, message: marker },
    ...items.slice(cardIndex + 1, roundEnd + 1),
    { type: 'message' as const, message: card },
    ...items.slice(roundEnd + 1),
  ]
}

const withLoopCardsAfterTheirRound = (items: readonly ConversationItem[]) =>
  items
    .flatMap((item) => (item.type === 'message' && item.message.step?.type === 'dev_loop' ? [item.message] : []))
    .reduce(withLoopCardAfterItsRound, items)

export const getConversation =
  (workspaceId: WorkspaceId, chatId: ChatId, viewerId: MemberId, spyriaRuntimeAvailable?: boolean) =>
  (snapshot: Snapshot): Conversation | null => {
    const chat = conversationChatIn(snapshot, workspaceId, chatId)
    if (!chat) return null
    const memberNameOf = memberNamesIn(snapshot, workspaceId)
    const memberName = (memberId: MemberId | null) => (memberId ? memberNameOf(memberId) : 'Agent')
    const avatarByMemberId = new Map(
      snapshot.memberships
        .filter((membership) => membership.workspaceId === workspaceId)
        .map((membership) => [membership.memberId, membership.avatar]),
    )
    const origin = chat.originChatId ? conversationChatIn(snapshot, workspaceId, chat.originChatId) : undefined
    const chatMessages = snapshot.messages.filter((message) => message.chatId === chatId)
    const hasActiveTurn = chat.agentTurnMessageId !== null
    const isOwner = chat.ownerId === viewerId
    const permissions = chatPermissionsIn(snapshot, workspaceId, viewerId)(chat)
    const canPost = can(permissions, 'chat.post')
    const machine = snapshot.workspaces.some((workspace) => workspace.id === workspaceId && workspace.localSessions)
      ? snapshot.runtimeHosts.find((host) => host.workspaceId === workspaceId && host.ownerId === viewerId)
      : undefined
    const connectedHarnesses = harnessIds.filter(
      (harness) => machine !== undefined && takesRuntimeWork(machine) && machine.capacity?.signedIn?.includes(harness),
    )
    const hasWorkspaceHost = workspacePermissionsIn(snapshot, workspaceId, viewerId).includes('runtimes.manage')
      ? snapshot.runtimeHosts.some(
          (host) => host.workspaceId === workspaceId && host.ownerId === null && takesRuntimeWork(host),
        )
      : spyriaRuntimeAvailable
    const hasMachineSession = snapshot.runtimes.some((runtime) => runtime.chatId === chatId && runtime.hostOnline)
    const runsOnChoices =
      isOwner &&
      !hasActiveTurn &&
      !hasMachineSession &&
      (hasWorkspaceHost !== undefined || connectedHarnesses.length === 0) &&
      !chatMessages.some(isAgentActivity)
        ? [...(hasWorkspaceHost || connectedHarnesses.length === 0 ? ['runtime' as const] : []), ...connectedHarnesses]
        : null
    const isChannel = chat.type === 'channel'
    const threadLastReadSeqOf = new Map(
      snapshot.threadReadMarkers
        .filter((marker) => marker.workspaceId === workspaceId && marker.memberId === viewerId)
        .map((marker) => [marker.threadRootId, marker.lastReadSeq]),
    )
    const repliesByRootId = Map.groupBy(
      chatMessages.filter((message) => message.threadRootId !== null),
      (message) => message.threadRootId,
    )
    const runtimesByMessageId = Map.groupBy(
      snapshot.runtimeOrigins.filter(inChat(workspaceId, chatId)),
      (origin) => origin.messageId,
    )
    const runtimeLinkOf = ({ runtimeChatId, startedBy }: RuntimeOriginRow): RuntimeLink => {
      const runtimeChat = conversationChatIn(snapshot, workspaceId, runtimeChatId)
      const canOpen = runtimeChat && can(chatPermissionsIn(snapshot, workspaceId, viewerId)(runtimeChat), 'chat.read')
      return { chatId: runtimeChatId, startedByName: memberName(startedBy), name: canOpen ? runtimeChat.name : null }
    }
    const withServerNames = toolServerNamerOf(
      new Map(workspaceConnectionsIn(snapshot, workspaceId).map(({ gatewayName, name }) => [gatewayName, name])),
    )
    const chatMessageById = new Map(chatMessages.map((message) => [message.id, message]))
    const repliesByPromptId = Map.groupBy(
      chatMessages.filter((message) => message.replyToId !== null),
      (message) => message.replyToId,
    )
    const isQueued = (message: MessageRow) =>
      !isChannel && message.deletedAt === null && isQueuedPrompt(message, repliesByPromptId.get(message.id) ?? [])
    const quoteOf = (quotedMessageId: MessageId | null): ConversationMessage['quote'] => {
      if (quotedMessageId === null) return null
      const quoted = chatMessageById.get(quotedMessageId)
      return {
        id: quotedMessageId,
        original: quoted
          ? {
              authorName: authorNameOf(quoted, memberNameOf),
              body: quoted.deletedAt === null ? quoted.body : '',
              isDeleted: quoted.deletedAt !== null,
            }
          : null,
      }
    }
    const conversationMessageOf = (message: (typeof chatMessages)[number]): ConversationMessage => {
      const step = message.step && withServerNames(message.step as StoredStep)
      const replies = repliesByRootId.get(message.id) ?? []
      const isThreadRoot = isChannel && message.threadRootId === null
      return {
        id: message.id,
        kind: message.kind,
        authorName: authorNameOf(message, memberNameOf),
        authorAvatar: (!isDevLoopPrompt(message) && message.authorId && avatarByMemberId.get(message.authorId)) || null,
        authorMemberId: message.kind === 'member' && !isDevLoopPrompt(message) ? message.authorId : null,
        createdAt: new Date(message.createdAt),
        body: message.body,
        attachments: message.attachments,
        step,
        replyToId: message.replyToId,
        isOriginalHidden: message.originalHidden === true,
        isOnViewersPrompt: message.replyToId !== null && chatMessageById.get(message.replyToId)?.authorId === viewerId,
        canEdit: canPost && isChangeableBy(message, viewerId) && (isChannel || isQueued(message)),
        isQueued: isQueued(message),
        isDeleted: message.deletedAt !== null,
        isEdited: message.editedAt !== null,
        isRunning: hasActiveTurn && message.replyToId === (chat.agentTurnReplyToId ?? chat.agentTurnMessageId),
        canReply: isThreadRoot && canPost && message.deletedAt === null,
        canQuote: canPost && message.deletedAt === null && quotableKinds.includes(message.kind),
        quote: quoteOf(message.quotedMessageId),
        thread: isThreadRoot
          ? {
              replies: replies.map(conversationMessageOf),
              newCount: replies.filter(
                (reply) =>
                  reply.seq > (threadLastReadSeqOf.get(message.id) ?? 0) &&
                  reply.authorId !== viewerId &&
                  reply.deletedAt === null,
              ).length,
            }
          : null,
        runtimes: (runtimesByMessageId.get(message.id) ?? []).map(runtimeLinkOf),
        ...(step?.type === 'question' &&
          step.answeredBy && { answeredByName: memberName(step.answeredBy as MemberId) }),
      }
    }
    const flowMessages = chatMessages.filter(isInChatFlow)
    const lastReadSeq =
      snapshot.readMarkers.find(
        (marker) => marker.workspaceId === workspaceId && marker.chatId === chatId && marker.memberId === viewerId,
      )?.lastReadSeq ?? 0
    const messages = flowMessages.map(conversationMessageOf)
    const latestCardOf = (type: 'pull_request' | 'dev_loop') =>
      [...snapshot.pinnedSteps, ...chatMessages]
        .filter((message) => message.chatId === chatId && message.step?.type === type)
        .reduce<MessageRow | undefined>(
          (latest, message) => (latest && latest.seq > message.seq ? latest : message),
          undefined,
        )
    const latestPullRequest = latestCardOf('pull_request')?.step as PullRequestStep | undefined
    const pullRequest =
      latestPullRequest && isOnBranch(latestPullRequest, chat.gitBranch) ? latestPullRequest : undefined
    const loopCard = latestCardOf('dev_loop')
    const activeLoopCard = loopCard && isActiveLoop(loopCard.step as DevLoopStep) ? loopCard : undefined
    return {
      title: chatTitleIn(snapshot, workspaceId, viewerId)(chat),
      isDirect: isDirectChat(chat),
      hasHiddenHistory: chat.hasHiddenHistory,
      hasExpiredHistory: chat.hasExpiredHistory,
      type: chat.type,
      model: chat.model,
      reasoningEffort: chat.reasoningEffort,
      subagentPolicy: chat.subagentPolicy,
      harness: chat.harness,
      localSession: chat.localSession === true,
      needsLlmKey:
        chat.type === 'runtime' &&
        chat.localSession !== true &&
        !snapshot.llmCredentials.some(ownedBy(workspaceId, viewerId)),
      context: chat.contextTokens === null ? null : { tokens: chat.contextTokens, window: chat.contextWindow },
      runsOn: runsOnOf(chat),
      isOwner,
      isFrozen: isFrozen({
        type: chat.type,
        isOwnerRemoved: snapshot.memberships.some(
          (member) =>
            member.workspaceId === workspaceId &&
            member.memberId === chat.ownerId &&
            (member.removedAt !== null || !hasAccessAt(member, Date.now())),
        ),
      }),
      canPost,
      canJoin: chat.visibility === 'public' && !participantIn(snapshot, workspaceId, viewerId)(chat),
      isShared: chat.visibility === 'public' || chatParticipantsIn(snapshot, workspaceId, chat.id).length > 1,
      canConfigure: can(permissions, 'session.configure'),
      runsOnChoices,
      gitBranch: chat.gitBranch,
      baseBranch: chat.baseBranch ?? null,
      repository: chat.repository,
      pullRequest: pullRequest ? { number: pullRequest.number, state: pullRequest.state, url: pullRequest.url } : null,
      ownerName: memberName(chat.ownerId),
      origin: origin ? { chatId: origin.id, name: origin.name, type: origin.type } : null,
      isAgentWorking: hasActiveTurn || chatMessages.some((message) => message.needsReply),
      isSettingUp:
        hasActiveTurn &&
        chatMessages.some((message) => message.replyToId === chat.agentTurnMessageId && isRunningSetupStep(message)),
      activeTurnId: chat.agentTurnMessageId,
      isReadMarkerBehind: flowMessages.some((message) => message.seq > lastReadSeq),
      messages,
      items: withLoopCardsAfterTheirRound(
        turnItemsOf(messages.filter((message) => message.id !== activeLoopCard?.id).flatMap(withThoughtsApart)),
      ),
      activeDevLoop: (activeLoopCard?.step as DevLoopStep | undefined) ?? null,
      latestDevLoopId: loopCard?.id ?? null,
    }
  }
