import {
  type ChatId,
  chatModelsOf,
  cheapestModelOf,
  createBoundedCache,
  defaultDeployment,
  disclosableMessageOf,
  type HarnessId,
  harnessOf,
  isPickableModel,
  log,
  type MemberId,
  type MessageId,
  signInNoticeOf,
  type WorkspaceId,
  withPricesOf,
} from '@spyria/kernel'
import {
  type AgentChat,
  type AgentConversation,
  type AgentEndpoint,
  type AgentLlmChoice,
  AgentStartFailure,
  type RuntimeReadiness,
} from '../contracts/agent.ts'
import type { UnitOfWork } from '../contracts/transactor.ts'
import { agentNotices, hasOutlivedWait, notReadyNoticeOf } from '../domain/agent-events.ts'
import type { Attachment } from '../domain/attachments.ts'
import { noReplyAuthorOf } from '../domain/git-actions.ts'
import type { Message } from '../domain/message.ts'
import { authorNameOf, isFrozen } from '../domain/message.ts'
import { modelNotAllowedNoticeOf, noLlmKeyNoticeOf, publicModelNameOf } from '../domain/model-call-failures.ts'
import { joinsRunningTurn } from '../domain/queued-prompts.ts'
import { agentPromptTextOf, type QuotedMessage } from '../domain/seed-message.ts'
import {
  piModelOf,
  sessionChoiceOf,
  sessionQuestions,
  sessionStateOf,
  thoughtLevelOf,
  unreachableSessionNoticeOf,
} from '../domain/session-routing.ts'
import {
  type AgentDependencies,
  beginAgentTurn,
  closeAgentTurn,
  noticeWaitingPrompts,
  pickUp,
  releaseAgentTurn,
  requeue,
} from './agent-turn.ts'
import { mayPrompt } from './chat-repository-access.ts'
import { decide, routingUnavailableOf } from './decide.ts'
import { loopOfPrompt } from './dev-loop-turns.ts'

type Input = { workspaceId: WorkspaceId; messageId: MessageId; isLastAttempt: boolean; isRetry: boolean }
type Prepared = { conversation: AgentConversation } | { refusal: string }
type NotReady = Exclude<RuntimeReadiness, { state: 'ready' | 'starting' }>

const runtimeStartPollMilliseconds = 500
const maximumEarlyRoutes = 1000

const quotedByPrompt = async ({ messages, members }: UnitOfWork, prompt: Message) => {
  const quoted = prompt.quotedMessageId ? await messages.findKept(prompt.quotedMessageId) : undefined
  if (!quoted) return undefined
  const memberName = quoted.authorId ? await members.displayNameOf(quoted.authorId) : ''
  const authorName = authorNameOf(quoted, () => memberName)
  return { ...quoted, authorName } satisfies QuotedMessage
}

const unsavedOnLastAttempt = (chat: AgentChat, attachmentId: string, isLastAttempt: boolean) => (error: unknown) => {
  if (!isLastAttempt) throw error
  log.warn({
    event: 'agent.attachment_unsaved',
    body: 'An attachment of the prompt could not be saved in the runtime',
    attributes: { 'workspace.id': chat.workspaceId, 'chat.id': chat.chatId, 'attachment.id': attachmentId },
    error,
  })
  return undefined
}

const savedAttachmentsOf = async (
  { transactor, agentClient }: Pick<AgentDependencies, 'transactor' | 'agentClient'>,
  {
    chat,
    conversation,
    attachments,
    isLastAttempt,
  }: { chat: AgentChat; conversation: AgentConversation; attachments: readonly Attachment[]; isLastAttempt: boolean },
) => {
  const savedPaths = new Map<string, string>()
  for (const { id, name, replaces } of attachments) {
    const content = await transactor.run((unitOfWork) => unitOfWork.attachments.contentOf(chat.chatId, id))
    const path =
      content &&
      (await agentClient
        .saveAttachment(conversation, { id, name, content, replaces })
        .catch(unsavedOnLastAttempt(chat, id, isLastAttempt)))
    if (path) savedPaths.set(id, path)
  }
  return savedPaths
}

const savedAttachmentListOf = (attachments: readonly Attachment[], savedPaths: ReadonlyMap<string, string>) =>
  attachments.flatMap(({ id, mediaType }) => {
    const path = savedPaths.get(id)
    return path ? [{ path, mediaType }] : []
  })

const pickUpQueuedPrompt = async (unitOfWork: UnitOfWork, chatId: ChatId) => {
  const { agentTurns, messages } = unitOfWork
  const turnPromptId = await agentTurns.lock(chatId)
  if (turnPromptId === null) return undefined
  const [queued] = (await agentTurns.waitingPrompts(chatId)).filter((prompt) => prompt.pickedUpAt === null)
  const turnPrompt = await messages.get(turnPromptId)
  if (!queued?.authorId || !joinsRunningTurn(turnPrompt, queued)) return undefined
  if (await loopOfPrompt(unitOfWork, turnPrompt)) return undefined
  if (!(await mayPrompt(unitOfWork, chatId, queued.authorId))) return undefined
  await pickUp(messages, queued)
  return queued
}

const handedToRunningTurn = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  conversation: AgentConversation,
  prompt: Message,
) => {
  const { transactor, agentClient } = dependencies
  const quoted = await transactor.run((unitOfWork) => quotedByPrompt(unitOfWork, prompt))
  const { attachments } = prompt
  const savedPaths = await savedAttachmentsOf(dependencies, { chat, conversation, attachments, isLastAttempt: true })
  return agentClient.joinTurn(
    conversation,
    agentPromptTextOf(prompt, undefined, quoted, savedPaths),
    prompt.id,
    savedAttachmentListOf(attachments, savedPaths),
  )
}

export const joinRunningTurn = async (dependencies: AgentDependencies, chat: AgentChat) => {
  const { transactor, runtimes } = dependencies
  const endpoint = await runtimes.endpointOf(chat)
  if (!endpoint?.conversationId) return undefined
  const conversation = { ...endpoint, conversationId: endpoint.conversationId }
  for (;;) {
    const prompt = await transactor.run((unitOfWork) => pickUpQueuedPrompt(unitOfWork, chat.chatId))
    if (!prompt) return undefined
    const isHanded = await handedToRunningTurn(dependencies, chat, conversation, prompt).catch((error) => {
      log.warn({
        event: 'agent.join_failed',
        body: 'Handing a message to the running turn failed; it waits for the next turn',
        attributes: { 'workspace.id': chat.workspaceId, 'chat.id': chat.chatId },
        error,
      })
      return false
    })
    if (!isHanded) return transactor.run((unitOfWork) => requeue(unitOfWork, prompt.id))
  }
}

const reachableChatModelsOf = async (
  { transactor, classifier }: Pick<AgentDependencies, 'transactor' | 'classifier'>,
  prompterId: MemberId,
) =>
  chatModelsOf(
    withPricesOf(
      (await transactor.run(({ routing }) => routing.reachableModels(prompterId))) ?? [],
      classifier?.listedModels() ?? [],
    ),
  )

export const piLlmOf = async (
  dependencies: Pick<AgentDependencies, 'transactor' | 'classifier'>,
  prompterId: MemberId,
  model: string,
  effort: string | null,
): Promise<AgentLlmChoice> => {
  const models = await reachableChatModelsOf(dependencies, prompterId)
  const listing = dependencies.classifier?.listedModels() ?? []
  const launched = models.some(({ id }) => id === model)
    ? models
    : [...models, { name: model, ...listing.find(({ id }) => id === model), id: model }]
  return {
    adapterModel: piModelOf(model),
    effort: thoughtLevelOf(effort),
    pi: {
      models: await Promise.all(
        launched.map(async ({ id, name, contextWindow }) => ({
          id,
          name,
          contextWindow,
          reasoning: true,
          readsImages: (await dependencies.classifier?.readsImages(id)) ?? false,
        })),
      ),
      compactionModel: cheapestModelOf(models)?.id ?? model,
    },
  }
}

export const fixedPiLlmOf = async (
  { classifier }: Pick<AgentDependencies, 'classifier'>,
  fixedModel: string,
): Promise<AgentLlmChoice> => {
  const model = fixedModel.replace(/^openai\//, '')
  const readsImages = (await classifier?.readsImages(model)) ?? false
  const pi = { models: [{ id: model, name: model, reasoning: true, readsImages }], compactionModel: model }
  return { adapterModel: piModelOf(model), pi }
}

const routeSession = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  prompterId: MemberId,
  prompt: Message,
) => {
  const { routing, reachable } = await dependencies.transactor.run(async ({ routing }) => ({
    routing: await routing.chatRouting(chat.chatId),
    reachable: (await routing.reachableModels(prompterId)) ?? [],
  }))
  const decision = await decide(dependencies, {
    models: reachable,
    chat,
    prompterId,
    ownerId: routing.ownerId,
    state: sessionStateOf(prompt.body, routing.mode),
    questions: sessionQuestions,
  })
  const choice = sessionChoiceOf({ reachable, answers: decision?.answers })
  return {
    choice: choice && {
      ...choice,
      reason: decision && !decision.failure ? choice.reason : routingUnavailableOf(decision?.failure),
    },
    answers: decision?.answers,
    costMicros: decision?.costMicros ?? 0,
    inputsDigest: decision?.inputsDigest ?? null,
  }
}

type EarlyRoute = { promptId: MessageId; routed: Awaited<ReturnType<typeof routeSession>> }
const earlyRoutes = createBoundedCache<string, Promise<EarlyRoute | undefined>>(maximumEarlyRoutes)
const earlyRouteKeyOf = ({ workspaceId, chatId }: AgentChat) => `${workspaceId}:${chatId}`

const firstPromptRouteOf = async (dependencies: AgentDependencies, chat: AgentChat) => {
  const prompt = await dependencies.transactor.run(async (unitOfWork) => {
    const { chats, agentTurns } = unitOfWork
    const next = (await chats.hasAgentSession(chat.chatId)) ? undefined : await agentTurns.nextPrompt(chat.chatId)
    const isRunnable =
      next?.authorId && !hasOutlivedWait(next, Date.now()) && (await mayPrompt(unitOfWork, chat.chatId, next.authorId))
    return isRunnable ? next : undefined
  })
  if (!prompt?.authorId) return undefined
  return { promptId: prompt.id, routed: await routeSession(dependencies, chat, prompt.authorId, prompt) }
}

const routeWhileStarting = (dependencies: AgentDependencies, chat: AgentChat) => {
  if (dependencies.fixedLlm || earlyRoutes.get(earlyRouteKeyOf(chat))) return
  earlyRoutes.set(
    earlyRouteKeyOf(chat),
    firstPromptRouteOf(dependencies, chat).catch(() => undefined),
  )
}

const takeEarlyRoute = (chat: AgentChat) => {
  const early = earlyRoutes.get(earlyRouteKeyOf(chat))
  earlyRoutes.delete(earlyRouteKeyOf(chat))
  return early
}

const routedFor = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  earlyRoute: Promise<EarlyRoute | undefined> | undefined,
  prompterId: MemberId,
  prompt: Message,
) => {
  const early = await earlyRoute
  return early?.promptId === prompt.id ? early.routed : routeSession(dependencies, chat, prompterId, prompt)
}

const relaunchedConversationOf = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  conversation: AgentConversation,
  llm: AgentLlmChoice,
) => {
  const { agentClient, runtimes, transactor } = dependencies
  await agentClient.deleteConversation(conversation).catch(() => undefined)
  await runtimes.forgetConversation(chat)
  const resumeSessionId = await transactor.run(({ agentEvents }) => agentEvents.lastSessionId(chat.chatId))
  return createdConversationOf(dependencies, chat, conversation, { ...llm, resumeSessionId })
}

const keepSession = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  conversation: AgentConversation,
  prompterId: MemberId,
): Promise<Prepared> => {
  const { transactor, agentClient, classifier } = dependencies
  const { routing, reachable, isAllowed } = await transactor.run(async ({ routing }) => {
    const chatRouting = await routing.chatRouting(chat.chatId)
    return {
      routing: chatRouting,
      reachable: (await routing.reachableModels(prompterId)) ?? [],
      isAllowed: !chatRouting.model || (await routing.allowsModel(chatRouting.model)),
    }
  })
  const { model, reasoningEffort, agentModel, agentReasoningEffort } = routing
  if (!model) return { conversation }
  if (!isAllowed) return { refusal: modelNotAllowedNoticeOf(publicModelNameOf(model)) }
  if (!isPickableModel(model, reachable, classifier?.listedModels() ?? []))
    return { refusal: unreachableSessionNoticeOf(model) }
  if (agentModel === model && agentReasoningEffort === reasoningEffort) return { conversation }
  const isSwitched =
    chatModelsOf(reachable).some((candidate) => candidate.id === model) &&
    (await agentClient.switchModel(conversation, piModelOf(model), thoughtLevelOf(reasoningEffort)).then(
      () => true,
      () => false,
    ))
  const kept = isSwitched
    ? conversation
    : await relaunchedConversationOf(
        dependencies,
        chat,
        conversation,
        await piLlmOf(dependencies, prompterId, model, reasoningEffort),
      )
  await transactor.run(({ routing }) => routing.setAgentModel(chat.chatId, model, reasoningEffort))
  return { conversation: kept }
}

const keepAdapterModel = async (
  { transactor, agentClient }: AgentDependencies,
  chat: AgentChat,
  conversation: AgentConversation,
): Promise<Prepared> => {
  const { model, reasoningEffort, agentModel, agentReasoningEffort } = await transactor.run(({ routing }) =>
    routing.chatRouting(chat.chatId),
  )
  const isModelChanged = Boolean(model) && model !== agentModel
  if (isModelChanged || (reasoningEffort && reasoningEffort !== agentReasoningEffort)) {
    await agentClient.switchModel(
      conversation,
      isModelChanged ? (model ?? undefined) : undefined,
      reasoningEffort ?? undefined,
    )
    await transactor.run(({ routing }) => routing.setAgentModel(chat.chatId, model, reasoningEffort))
  }
  return { conversation }
}

const storedConversationOf = async (
  { runtimes, agentClient }: AgentDependencies,
  chat: AgentChat,
  { conversationId, ...endpoint }: AgentEndpoint,
) => {
  if (conversationId === null) return undefined
  const stored = { ...endpoint, conversationId }
  const status = await agentClient.statusOf(stored)
  if (status !== undefined && status !== 'error') return stored
  if (status === 'error') await agentClient.deleteConversation(stored).catch(() => undefined)
  await runtimes.forgetConversation(chat)
  return undefined
}

const checkoutWithOwnerOf = async ({ transactor, checkouts }: AgentDependencies, chat: AgentChat) => {
  const checkout = await checkouts?.checkoutOf(chat)
  if (!checkouts || !checkout) return checkout
  const { owner, setupCommand } = await transactor.run(async ({ chats, members }) => {
    const { ownerId, repository } = await chats.get(chat.chatId)
    return {
      owner: ownerId && { ownerId, ownerName: await members.displayNameOf(ownerId) },
      setupCommand: await chats.setupCommandOf(repository),
    }
  })
  const configured = { ...checkout, ...(setupCommand && { setupCommand }) }
  if (!owner) return configured
  const githubAuthor = await checkouts.authorOf(chat, owner.ownerId).catch(() => undefined)
  const author = githubAuthor ?? noReplyAuthorOf(owner.ownerName, owner.ownerId)
  return { ...configured, author }
}

const createdConversationOf = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  endpoint: AgentEndpoint,
  llm: AgentLlmChoice,
): Promise<AgentConversation> => {
  const { runtimes, agentClient } = dependencies
  const newId = crypto.randomUUID()
  const conversation = { ...endpoint, conversationId: await runtimes.rememberConversation(chat, newId) }
  if (conversation.conversationId === newId) {
    const checkout = await checkoutWithOwnerOf(dependencies, chat).catch((error: Error) => {
      throw new AgentStartFailure(disclosableMessageOf(error))
    })
    await agentClient.createConversation(conversation, await runtimes.issueLlmToken(chat), llm, undefined, checkout)
  }
  return conversation
}

const machineConversationFor = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  endpoint: AgentEndpoint,
  harness: HarnessId,
) => {
  const { transactor } = dependencies
  const { model, reasoningEffort } = await transactor.run(({ routing }) => routing.chatRouting(chat.chatId))
  const resumeSessionId = await transactor.run(({ agentEvents }) => agentEvents.lastSessionId(chat.chatId))
  const conversation = await createdConversationOf(dependencies, chat, endpoint, {
    harness,
    resumeSessionId,
    adapterModel: model ?? undefined,
    effort: reasoningEffort ?? undefined,
  })
  await transactor.run(({ routing }) => routing.setAgentModel(chat.chatId, model, reasoningEffort))
  return conversation
}

const conversationFor = async (
  dependencies: AgentDependencies,
  chat: AgentChat,
  { endpoint, signedIn }: Extract<RuntimeReadiness, { state: 'ready' }>,
  prompt: Message,
  harness: HarnessId | undefined,
): Promise<Prepared> => {
  const { transactor, fixedLlm, deployment = defaultDeployment } = dependencies
  const earlyRoute = takeEarlyRoute(chat)
  const prompterId = prompt.authorId
  if (harness && !signedIn.includes(harness)) return { refusal: signInNoticeOf(harness, deployment) }
  const storedConversation = await storedConversationOf(dependencies, chat, endpoint)
  if (storedConversation) {
    if (harness) return keepAdapterModel(dependencies, chat, storedConversation)
    return fixedLlm || !prompterId
      ? { conversation: storedConversation }
      : keepSession(dependencies, chat, storedConversation, prompterId)
  }
  if (harness) return { conversation: await machineConversationFor(dependencies, chat, endpoint, harness) }
  const routed =
    fixedLlm || !prompterId ? undefined : await routedFor(dependencies, chat, earlyRoute, prompterId, prompt)
  const llm: AgentLlmChoice | undefined =
    routed?.choice && prompterId
      ? {
          ...(await piLlmOf(dependencies, prompterId, routed.choice.model.id, routed.choice.effort)),
          resumeSessionId: await transactor.run(({ agentEvents }) => agentEvents.lastSessionId(chat.chatId)),
        }
      : fixedLlm && (await fixedPiLlmOf(dependencies, fixedLlm.model))
  if (!llm)
    return {
      refusal: noLlmKeyNoticeOf(await transactor.run(({ members }) => members.displayNameOf(prompterId as MemberId))),
    }
  const conversation = await createdConversationOf(dependencies, chat, endpoint, llm)
  if (routed?.choice && prompterId) {
    const { model, effort, reason } = routed.choice
    await transactor.run(async ({ routing }) => {
      await routing.update(chat.chatId, { model: model.id, reasoningEffort: effort })
      await routing.setAgentModel(chat.chatId, model.id, effort)
      await routing.record({
        chatId: chat.chatId,
        conversationId: conversation.conversationId,
        role: 'session',
        memberId: prompterId,
        inputsDigest: routed.inputsDigest,
        classifierOutput: routed.answers ?? null,
        model: model.id,
        reason,
        costMicros: routed.costMicros,
      })
    })
  }
  return { conversation }
}

export const startAgentSession = async (
  dependencies: AgentDependencies,
  { workspaceId, chatId }: { workspaceId: WorkspaceId; chatId: ChatId },
) => {
  const { transactor, runtimes, eventSockets } = dependencies
  const storedChat = await transactor.run(({ chats }) => chats.get(chatId))
  const { type, localSession, harness, archived } = storedChat
  if (type !== 'runtime' || !localSession || archived || isFrozen(storedChat)) return undefined
  const chat = { workspaceId, chatId }
  const readiness = await runtimes.ensureRunning(chat)
  if (readiness.state === 'starting') return { retryInMilliseconds: runtimeStartPollMilliseconds }
  if (readiness.state !== 'ready') return undefined
  if (!readiness.signedIn.includes(harnessOf(harness))) return undefined
  await eventSockets.ensureOpen(
    chat,
    (await storedConversationOf(dependencies, chat, readiness.endpoint)) ??
      (await machineConversationFor(dependencies, chat, readiness.endpoint, harnessOf(harness))),
    null,
  )
  return undefined
}

export const promptAgent = async (
  dependencies: AgentDependencies,
  { workspaceId, messageId, isLastAttempt, isRetry }: Input,
) => {
  const { transactor, runtimes, agentClient, eventSockets } = dependencies
  const { chatId, type, localSession, harness, archived, isOwnerRemoved } = await transactor.run(
    async ({ messages, chats }) => {
      const message = await messages.get(messageId)
      return { chatId: message.chatId, ...(await chats.get(message.chatId)) }
    },
  )
  if (type !== 'runtime' || archived) return undefined
  if (isFrozen({ type, isOwnerRemoved })) {
    const promptOfUnfrozenChat = await transactor.run(async (unitOfWork) => {
      const prompt = await beginAgentTurn(unitOfWork, chatId)
      if (prompt) await releaseAgentTurn(unitOfWork, chatId, prompt.id)
      return prompt
    })
    return promptOfUnfrozenChat ? { retryInMilliseconds: runtimeStartPollMilliseconds } : undefined
  }
  const chat = { workspaceId, chatId }
  const waitForRuntime = (readiness: NotReady, releasedPromptId?: MessageId) =>
    transactor.run(async (unitOfWork) => {
      if (releasedPromptId) await releaseAgentTurn(unitOfWork, chatId, releasedPromptId)
      await noticeWaitingPrompts(unitOfWork, chatId, notReadyNoticeOf(readiness, localSession === true))
    })
  if (localSession && (await transactor.run(({ chats }) => chats.isSessionStartPending(chatId))))
    return { retryInMilliseconds: runtimeStartPollMilliseconds }
  const readiness = await runtimes.ensureRunning(chat)
  if (readiness.state === 'starting') {
    if (!localSession) routeWhileStarting(dependencies, chat)
    return { retryInMilliseconds: runtimeStartPollMilliseconds }
  }
  if (readiness.state !== 'ready') {
    takeEarlyRoute(chat)
    if (readiness.state === 'archived') return undefined
    return waitForRuntime(readiness, isRetry ? messageId : undefined)
  }
  const prompt = await transactor.run((unitOfWork) =>
    beginAgentTurn(unitOfWork, chatId, isRetry ? messageId : undefined),
  )
  if (!prompt) return transactor.run(({ agentJobs }) => agentJobs.joinTurn(chatId))
  if (prompt.authorId) dependencies.onTurnPrompter?.(chat, prompt.authorId)
  let conversation: AgentConversation
  try {
    const prepared = await conversationFor(
      dependencies,
      chat,
      readiness,
      prompt,
      localSession ? harnessOf(harness) : undefined,
    )
    if ('refusal' in prepared)
      return transactor.run((unitOfWork) => closeAgentTurn(unitOfWork, chatId, prompt.id, () => prepared.refusal))
    conversation = prepared.conversation
    await eventSockets.ensureOpen(chat, conversation, prompt.id)
    const { seed, quoted } = await transactor.run(async (unitOfWork) => ({
      seed: await unitOfWork.messages.seedFor(prompt),
      quoted: await quotedByPrompt(unitOfWork, prompt),
    }))
    const attachments = [...(seed?.attachments ?? []), ...prompt.attachments]
    const savedPaths = await savedAttachmentsOf(dependencies, { chat, conversation, attachments, isLastAttempt })
    await agentClient.sendMessage(
      conversation,
      agentPromptTextOf(prompt, seed, quoted, savedPaths),
      prompt.id,
      savedAttachmentListOf(attachments, savedPaths),
    )
  } catch (error) {
    if (await runtimes.isWaitingOnHost(chat)) return waitForRuntime({ state: 'host_offline' }, prompt.id)
    if (!(error instanceof AgentStartFailure) && !isLastAttempt) {
      if (prompt.id !== messageId) await transactor.run((unitOfWork) => releaseAgentTurn(unitOfWork, chatId, prompt.id))
      throw error
    }
    const notice = `${agentNotices.couldNotStart}: ${disclosableMessageOf(error)}`
    return transactor.run((unitOfWork) => closeAgentTurn(unitOfWork, chatId, prompt.id, () => notice))
  }
  if ((await transactor.run(({ agentTurns }) => agentTurns.lock(chatId))) !== prompt.id)
    await agentClient.interrupt(conversation, prompt.id)
  await runtimes.touch(chat)
  return undefined
}
