import type { Query, Transaction } from '@rocicorp/zero'
import {
  activeAgentTurns,
  advanceChatReadMarker,
  advanceThreadReadMarker,
  aiProviderAllowListOf,
  appendChatEvent,
  appendWorkspaceEvent,
  chatEventsOf,
  chatRoutingOf,
  chatTurnOf,
  copySentAttachments,
  deleteMessageAttachments,
  enqueueJob,
  insertAttachment,
  insertDelegation,
  insertRoutingDecision,
  insertToolCall,
  isChatEventStored,
  isJobPending,
  isSessionStartPending,
  keepDeletedMessageText,
  lastAgentEvent,
  lastConversationEvent,
  lastSessionId,
  linkAttachments,
  listedModelsOf,
  lockChat,
  lockChatTurn,
  lockPendingAttachments,
  memberModelsOf,
  modelCallCostSince,
  openTaskStepsOf,
  pendingPrompts,
  redactDeletedMessageEvents,
  runningDelegationOfTokenHash,
  runningDelegationsIn,
  sentAttachmentOf,
  setChatAgentModel,
  setChatTurnFailure,
  setChatTurnPrompter,
  setDelegationFields,
  stopRunningDelegations,
  storedAttachmentBytesOf,
} from '@spyria/db/server-writes'
import type { Message as MessageRow, Schema } from '@spyria/db/zero'
import {
  caseVariantsOf,
  chatPermissionsOf,
  inChatFlow,
  isOwnerRemoved,
  likeEscaped,
  readableBy,
  type Transact,
  transactingTransactor,
  transactorOver,
  zql,
} from '@spyria/db/zero-queries'
import {
  agentActor,
  browserSettingsFrom,
  type ChatId,
  ChatNotFound,
  type ChatPermission,
  chatId,
  devLoopSettingsFrom,
  ForeignWorkspace,
  githubConnectionId,
  type HarnessId,
  hasAccessAt,
  isAllowedModel,
  type MemberId,
  type MessageId,
  mayRoleUseRepository,
  memberActor,
  memberId,
  messageId,
  repositoryRestrictionsFrom,
  setupCommandOf,
  setupCommandsFrom,
  type WorkspaceId,
  workspaceId,
} from '@spyria/kernel'
import { removeChatRuntimeOnServer, stopChatRuntimeOnServer } from '@spyria/runtime/published'
import type { ParticipantChange } from '../contracts/repositories.ts'
import type { ConversationTransactor, UnitOfWork } from '../contracts/transactor.ts'
import { agentJobTypes, agentSweepIntervalMilliseconds, waitingNotices } from '../domain/agent-events.ts'
import type { StoredStep } from '../domain/agent-steps.ts'
import { MessageNotFound } from '../domain/errors.ts'
import { agentActivityKinds, type Message, type MessageChange } from '../domain/message.ts'
import { MessageBody } from '../domain/message-body.ts'
import {
  type AgentEventPayload,
  type ChangedPayload,
  messagesFromEvents,
  type PostedPayload,
  type StepChangedPayload,
} from '../domain/message-events.ts'
import type { PublicChatMessage } from '../domain/public-chats.ts'

const dateOrNull = (time: number | null) => (time === null ? null : new Date(time))
const timeOrNull = (date: Date | null) => date?.getTime() ?? null

const toMessage = ({ seq, attachments, deletedAt, ...row }: MessageRow): Message => {
  const fields = {
    ...row,
    id: messageId(row.id),
    workspaceId: workspaceId(row.workspaceId),
    chatId: chatId(row.chatId),
    authorId: row.authorId === null ? null : memberId(row.authorId),
    attachments: attachments ?? [],
    createdAt: new Date(row.createdAt),
    editedAt: dateOrNull(row.editedAt),
    pickedUpAt: dateOrNull(row.pickedUpAt ?? null),
    replyToId: row.replyToId === null ? null : messageId(row.replyToId),
    threadRootId: row.threadRootId === null ? null : messageId(row.threadRootId),
    quotedMessageId: row.quotedMessageId === null ? null : messageId(row.quotedMessageId),
    step: row.step as StoredStep | null,
  }
  return deletedAt === null
    ? {
        ...fields,
        status: 'live',
        body: MessageBody(row.body, { allowsBlank: fields.attachments.length > 0 }),
      }
    : { ...fields, status: 'deleted', body: row.body as MessageBody, deletedAt: new Date(deletedAt) }
}

const withoutStatus = ({ status, ...message }: Message) => message

const conversationMessages = (messages: Query<'messages', Schema>) =>
  messages.where('kind', 'IN', ['member', 'agent']).where('deletedAt', 'IS', null).where('hidden', false)

const toPublicChatMessage = (row: MessageRow, threadReplies: number): PublicChatMessage => ({
  id: messageId(row.id),
  chatId: chatId(row.chatId),
  kind: row.kind === 'agent' ? 'agent' : 'member',
  authorId: row.authorId === null ? null : memberId(row.authorId),
  step: row.step as StoredStep | null,
  body: row.body,
  createdAt: new Date(row.createdAt),
  threadRootId: row.threadRootId === null ? null : messageId(row.threadRootId),
  threadReplies,
})

const advanceReadMarker = async (
  newest: { seq: number } | undefined,
  stored: { lastReadSeq: number } | undefined,
  write: (lastReadSeq: number) => Promise<void>,
) => {
  if (newest && !(stored && stored.lastReadSeq >= newest.seq)) await write(newest.seq)
}

const isPosted = (type: MessageChange['type']) => type === 'message.posted' || type === 'message.replied'

const payloadOf = ({
  type,
  message,
}: MessageChange): PostedPayload | ChangedPayload | StepChangedPayload | Pick<ChangedPayload, 'messageId'> =>
  isPosted(type)
    ? {
        kind: message.kind,
        body: message.body,
        replyToId: message.replyToId,
        ...(message.threadRootId && { threadRootId: message.threadRootId }),
        ...(message.quotedMessageId && { quotedMessageId: message.quotedMessageId }),
        ...(message.step && { step: message.step }),
        ...(message.attachments.length > 0 && { attachments: message.attachments }),
      }
    : type === 'message.edited'
      ? { messageId: message.id, body: message.body }
      : type === 'message.step_changed'
        ? { messageId: message.id, step: message.step }
        : { messageId: message.id }

export const createZeroTransactor = (tx: Transaction, contextWorkspaceId: WorkspaceId): ConversationTransactor => {
  const newestInChat = (id: ChatId) =>
    tx.run(zql.messages.where('workspaceId', contextWorkspaceId).where('chatId', id).orderBy('seq', 'desc').one())
  const appendEvent = async (change: MessageChange) => {
    const { message } = change
    if (tx.location === 'client') return ((await newestInChat(message.chatId))?.seq ?? 0) + 1
    return appendChatEvent(tx, {
      workspaceId: message.workspaceId,
      chatId: message.chatId,
      type: change.type,
      actor: change.actor,
      payload: payloadOf(change),
      createdAt:
        change.type === 'message.step_changed' || change.type === 'message.requeued'
          ? new Date()
          : change.type === 'message.picked_up'
            ? (change.message.pickedUpAt ?? new Date())
            : message.status === 'deleted'
              ? message.deletedAt
              : (message.editedAt ?? message.createdAt),
      ...(isPosted(change.type) && { id: message.id }),
    })
  }
  const inContextWorkspace = (message: Message) => {
    if (message.workspaceId !== contextWorkspaceId) throw new ForeignWorkspace()
    return message
  }
  const repliesTo = (promptId: MessageId) =>
    zql.messages.where('workspaceId', contextWorkspaceId).where('replyToId', promptId)
  const participantRow = (id: ChatId, member: string) =>
    tx.run(
      zql.chatParticipants.where('workspaceId', contextWorkspaceId).where('chatId', id).where('userId', member).one(),
    )
  const changeParticipant = async ({ type, chatId: id, memberId: member, roleId, actorId }: ParticipantChange) => {
    const key = { workspaceId: contextWorkspaceId, chatId: id, userId: member }
    if (roleId === null) await tx.mutate.chatParticipants.delete(key)
    else await tx.mutate.chatParticipants.upsert({ ...key, roleId })
    if (tx.location === 'server')
      await appendChatEvent(tx, {
        workspaceId: contextWorkspaceId,
        chatId: id,
        type,
        actor: memberActor(actorId),
        payload: { memberId: member, ...(roleId !== null && { roleId }) },
        createdAt: new Date(),
      })
  }
  const displayNamesOf = async (ids: readonly MemberId[]) => {
    const nameByMemberId = new Map(
      ids.length === 0
        ? []
        : (await tx.run(zql.memberships.where('workspaceId', contextWorkspaceId).where('userId', 'IN', [...ids]))).map(
            (membership) => [membership.userId, membership.displayName],
          ),
    )
    return (id: MemberId) => nameByMemberId.get(id) ?? 'a member'
  }
  const activeMembershipOf = async (id: MemberId) => {
    const membership = await tx.run(
      zql.memberships.where('workspaceId', contextWorkspaceId).where('userId', id).where('removedAt', 'IS', null).one(),
    )
    return membership && hasAccessAt(membership, Date.now()) ? membership : undefined
  }
  const publicChatsReadableBy = (readerId: MemberId) => (chats: Query<'chats', Schema>) =>
    readableBy(readerId)(chats.where('workspaceId', contextWorkspaceId).where('visibility', 'public')).where(
      'archived',
      false,
    )
  const messageRow = (id: string) => tx.run(zql.messages.where('workspaceId', contextWorkspaceId).where('id', id).one())
  const enqueue = (type: string, payload: object, delayMilliseconds = 0, serialKey?: string) =>
    enqueueJob(tx, {
      workspaceId: contextWorkspaceId,
      type,
      payload,
      delayMilliseconds,
      ...(serialKey && { serialKey }),
    }).then(() => undefined)
  const ownedStepCard = async (id: ChatId, type: 'pull_request' | 'dev_loop') => {
    const row = await tx.run(
      zql.messages
        .where('workspaceId', contextWorkspaceId)
        .where('chatId', id)
        .where('kind', 'step')
        .where('authorId', 'IS NOT', null)
        .where('body', type)
        .orderBy('seq', 'desc')
        .one(),
    )
    return row?.step?.type === type ? toMessage(row) : undefined
  }
  const waitingPromptIds = (id: ChatId) => pendingPrompts(tx, contextWorkspaceId, id, waitingNotices)
  const getMessage = async (id: MessageId) => {
    const row = await messageRow(id)
    if (!row) throw new MessageNotFound(id)
    return toMessage(row)
  }
  const rowOf = (message: Message) => ({
    ...withoutStatus(inContextWorkspace(message)),
    body: message.status === 'deleted' ? '' : message.body,
    createdAt: message.createdAt.getTime(),
    historyDatedAt: message.createdAt.getTime(),
    editedAt: timeOrNull(message.editedAt),
    pickedUpAt: timeOrNull(message.pickedUpAt),
    deletedAt: message.status === 'deleted' ? message.deletedAt.getTime() : null,
  })
  const insertShown = (message: Message, seq: number) =>
    tx.mutate.messages.insert({ ...rowOf(message), seq, hidden: false, originalHidden: false })
  const unitOfWork: UnitOfWork = {
    messages: {
      get: getMessage,
      lock: async (id) => {
        await lockChat(tx, contextWorkspaceId, (await getMessage(id)).chatId)
        return getMessage(id)
      },
      lockKept: async (id) => {
        await lockChat(tx, contextWorkspaceId, (await getMessage(id)).chatId)
        const row = await messageRow(id)
        if (!row || row.hidden) throw new MessageNotFound(id)
        return toMessage(row)
      },
      record: async (change) => {
        const row = rowOf(change.message)
        const seq = await appendEvent(change)
        if (isPosted(change.type)) await insertShown(change.message, seq)
        else await tx.mutate.messages.update(row)
        if (
          change.type === 'message.deleted' &&
          change.message.status === 'deleted' &&
          change.actor.kind === 'member'
        ) {
          const deleted = {
            workspaceId: contextWorkspaceId,
            chatId: change.message.chatId,
            messageId: change.message.id,
          }
          await keepDeletedMessageText(tx, {
            ...deleted,
            body: change.message.body,
            deletedBy: change.actor.id,
            deletedAt: change.message.deletedAt,
          })
          await redactDeletedMessageEvents(tx, deleted)
        }
      },
      project: insertShown,
      find: async (id) => {
        const row = await messageRow(id)
        return row && toMessage(row)
      },
      findKept: async (id) => {
        const row = await messageRow(id)
        return row && !row.hidden ? toMessage(row) : undefined
      },
      setStep: (id, step) => tx.mutate.messages.update({ workspaceId: contextWorkspaceId, id, step }),
      replies: async (promptId) => (await tx.run(repliesTo(promptId).orderBy('seq', 'asc'))).map(toMessage),
      openTaskSteps: (promptId) => openTaskStepsOf<StoredStep>(tx, contextWorkspaceId, promptId),
      thread: async (id, rootId) =>
        (
          await tx.run(
            zql.messages
              .where('workspaceId', contextWorkspaceId)
              .where('chatId', id)
              .where(({ or, cmp }) => or(cmp('id', rootId), cmp('threadRootId', rootId)))
              .where('hidden', false)
              .orderBy('seq', 'asc'),
          )
        ).map(toMessage),
      history: async (id) => {
        const hiddenIds = new Set(
          (
            await tx.run(
              zql.messages.where('workspaceId', contextWorkspaceId).where('chatId', id).where('hidden', true),
            )
          ).map((row) => row.id),
        )
        return messagesFromEvents(await chatEventsOf(tx, contextWorkspaceId, id))
          .filter((message) => (message.kind === 'member' || message.kind === 'agent') && !hiddenIds.has(message.id))
          .map(({ createdAt, editedAt, deletedAt, pickedUpAt, ...message }) =>
            toMessage({
              ...message,
              createdAt: createdAt.getTime(),
              editedAt: timeOrNull(editedAt),
              deletedAt: timeOrNull(deletedAt),
              pickedUpAt: timeOrNull(pickedUpAt),
              originalCreatedAt: null,
              historyDatedAt: createdAt.getTime(),
              hidden: false,
              originalHidden: false,
            }),
          )
      },
      pullRequestCard: (id) => ownedStepCard(id, 'pull_request'),
      hasPullRequestCard: async (id, number) =>
        (
          await tx.run(
            zql.messages
              .where('workspaceId', contextWorkspaceId)
              .where('chatId', id)
              .where('kind', 'step')
              .where('body', 'pull_request'),
          )
        ).some((row) => {
          const step = row.step as StoredStep | null
          return step?.type === 'pull_request' && step.number === number
        }),
      devLoopCard: (id) => ownedStepCard(id, 'dev_loop'),
      seedFor: async (prompt) => {
        const memberMessages = zql.messages
          .where('workspaceId', contextWorkspaceId)
          .where('chatId', prompt.chatId)
          .where('kind', 'member')
          .orderBy('seq', 'asc')
        const [seed, firstLivePrompt, earlierTurnReply] = await Promise.all([
          tx.run(
            memberMessages
              .where('replyToId', 'IS NOT', null)
              .where('deletedAt', 'IS', null)
              .where('hidden', false)
              .one(),
          ),
          tx.run(memberMessages.where('replyToId', 'IS', null).where('deletedAt', 'IS', null).one()),
          tx.run(
            zql.messages
              .where('workspaceId', contextWorkspaceId)
              .where('chatId', prompt.chatId)
              .where('kind', 'IN', agentActivityKinds)
              .where('authorId', 'IS', null)
              .where('replyToId', '!=', prompt.id)
              .orderBy('seq', 'asc')
              .one(),
          ),
        ])
        return seed && firstLivePrompt?.id === prompt.id && !earlierTurnReply ? toMessage(seed) : undefined
      },
    },
    attachments: {
      store: ({ chatId: id, uploaderId, ...attachment }) =>
        insertAttachment(tx, { ...attachment, workspaceId: contextWorkspaceId, chatId: id, uploaderId }).then(
          () => undefined,
        ),
      claim: async (id, uploaderId, requested) =>
        requested.length === 0 || tx.location === 'client'
          ? requested
          : lockPendingAttachments(tx, {
              workspaceId: contextWorkspaceId,
              chatId: id,
              uploaderId,
              ids: requested.map((attachment) => attachment.id),
            }),
      link: async (id, attachments) => {
        if (attachments.length > 0)
          await linkAttachments(
            tx,
            contextWorkspaceId,
            id,
            attachments.map((attachment) => attachment.id),
          )
      },
      discard: async (id) => {
        await deleteMessageAttachments(tx, contextWorkspaceId, id)
      },
      storedBytes: (uploaderId) => storedAttachmentBytesOf(tx, contextWorkspaceId, uploaderId),
      contentOf: async (id, attachmentId) =>
        (await sentAttachmentOf(tx, contextWorkspaceId, id, attachmentId))?.content,
      carry: async ({ sourceChatId, chatId: id, messageId: carriedTo, uploaderId, attachments }) => {
        if (attachments.length > 0)
          await copySentAttachments(tx, {
            workspaceId: contextWorkspaceId,
            sourceChatId,
            chatId: id,
            messageId: carriedTo,
            uploaderId,
            copies: attachments.map(({ id: copyId, sourceId }) => ({ id: copyId, sourceId })),
          })
      },
    },
    agentJobs: {
      prompt: (message) => enqueue(agentJobTypes.prompt, { messageId: message.id }),
      startSession: (chatId) => enqueue(agentJobTypes.startSession, { chatId }),
      interrupt: (interrupt) => enqueue(agentJobTypes.interrupt, interrupt),
      joinTurn: (id) => enqueue(agentJobTypes.join, { chatId: id }, 0, `${agentJobTypes.join}/${id}`),
      isInterruptRequested: (id, promptId) =>
        isJobPending(tx, contextWorkspaceId, agentJobTypes.interrupt, { chatId: id, promptId }),
      restartSession: (restart) => enqueue(agentJobTypes.restartSession, restart),
      sweepLater: () => enqueue(agentJobTypes.sweep, {}, agentSweepIntervalMilliseconds),
    },
    members: {
      displayNameOf: async (id) => (await displayNamesOf([id]))(id),
      displayNamesOf,
      hasLlmCredential: async (id) =>
        (await tx.run(zql.llmCredentials.where('workspaceId', contextWorkspaceId).where('userId', id).one())) !==
        undefined,
      isMember: async (id) => (await activeMembershipOf(id)) !== undefined,
      activeRoleOf: async (id) => (await activeMembershipOf(id))?.role,
      mayUseRepository: async (id, repository) => {
        const [membership, workspace] = await Promise.all([
          activeMembershipOf(id),
          tx.run(zql.workspaces.where('workspaceId', contextWorkspaceId).one()),
        ])
        return (
          membership !== undefined &&
          mayRoleUseRepository(
            repositoryRestrictionsFrom(workspace?.repositoryRestrictions),
            membership.role,
            repository,
          )
        )
      },
    },
    agentTurns: {
      lock: async (id) => {
        const promptId = await lockChatTurn(tx, contextWorkspaceId, id)
        return promptId ? messageId(promptId) : null
      },
      set: async (id, prompt) => {
        await tx.mutate.chats.update({
          workspaceId: contextWorkspaceId,
          id,
          agentTurnMessageId: prompt?.id ?? null,
          agentTurnReplyToId: null,
        })
        await setChatTurnPrompter(tx, contextWorkspaceId, id, prompt?.authorId ?? null)
      },
      replyTarget: async (id) => {
        const chat = await tx.run(zql.chats.where('workspaceId', contextWorkspaceId).where('id', id).one())
        return chat?.agentTurnReplyToId ? messageId(chat.agentTurnReplyToId) : null
      },
      setReplyTarget: (id, promptId) =>
        tx.mutate.chats.update({ workspaceId: contextWorkspaceId, id, agentTurnReplyToId: promptId }),
      modelCallTurn: async (id) => {
        const turn = await chatTurnOf(tx, contextWorkspaceId, id)
        return turn?.promptId && turn.prompterId && !turn.localSession
          ? {
              promptId: messageId(turn.promptId),
              prompterId: memberId(turn.prompterId),
              ownerId: turn.ownerId === null ? null : memberId(turn.ownerId),
              sessionId: turn.sessionId,
            }
          : undefined
      },
      toolCallTurn: async (id) => {
        const turn = await chatTurnOf(tx, contextWorkspaceId, id)
        return {
          ownerId: turn?.ownerId ? memberId(turn.ownerId) : null,
          prompterId: turn?.promptId && turn.prompterId ? memberId(turn.prompterId) : null,
          promptId: turn?.promptId ? messageId(turn.promptId) : null,
          toolServersOff: turn?.toolServersOff ?? [],
        }
      },
      lastFailure: async (id) => (await chatTurnOf(tx, contextWorkspaceId, id))?.failure ?? null,
      recordFailure: async (id, promptId, notice) => {
        await setChatTurnFailure(tx, contextWorkspaceId, id, promptId, notice)
      },
      nextPrompt: async (id) => {
        const [promptId] = await waitingPromptIds(id)
        return promptId === undefined ? undefined : getMessage(messageId(promptId))
      },
      waitingPrompts: async (id) =>
        Promise.all((await waitingPromptIds(id)).map((promptId) => getMessage(messageId(promptId)))),
      hasReply: async (promptId) =>
        (await tx.run(repliesTo(promptId).where('kind', '!=', 'notice').one())) !== undefined,
      hasNotice: async (promptId, texts) =>
        (await tx.run(
          repliesTo(promptId)
            .where('kind', 'notice')
            .where('body', 'IN', [...texts])
            .one(),
        )) !== undefined,
      active: async () =>
        (await activeAgentTurns(tx, contextWorkspaceId)).map((turn) => ({
          chatId: chatId(turn.chatId),
          promptId: messageId(turn.promptId),
          lastEventAt: Number(turn.lastEventAt),
        })),
    },
    agentEvents: {
      append: async (id, event, replyToId, at, delegation) => {
        if (tx.location !== 'server' || (await isChatEventStored(tx, contextWorkspaceId, event.id))) return undefined
        const payload: AgentEventPayload = {
          replyToId,
          event,
          ...(delegation && { delegation }),
        }
        const prompter = replyToId && (await messageRow(replyToId))?.authorId
        return appendChatEvent(tx, {
          workspaceId: contextWorkspaceId,
          chatId: id,
          id: event.id,
          type: 'agent.event',
          actor: agentActor(id, prompter ? memberId(prompter) : null),
          payload,
          createdAt: at,
        })
      },
      last: async (id) => {
        const last = await lastAgentEvent(tx, contextWorkspaceId, id)
        return last && { ...last, replyToId: last.replyToId === null ? null : messageId(last.replyToId) }
      },
      lastOfConversation: (id, conversationId) => lastConversationEvent(tx, contextWorkspaceId, id, conversationId),
      lastSessionId: (id) => lastSessionId(tx, contextWorkspaceId, id),
    },
    browserPages: {
      open: (id, page, openedAt) =>
        tx.mutate.browserPages.upsert({
          workspaceId: contextWorkspaceId,
          chatId: id,
          ...page,
          openedAt: openedAt.getTime(),
        }),
    },
    browser: {
      settings: async () =>
        browserSettingsFrom((await tx.run(zql.workspaces.where('workspaceId', contextWorkspaceId).one()))?.browser),
      recordVisit: async ({ chatId: visitedChatId, memberId: visitorId, url }) => {
        await appendWorkspaceEvent(tx, {
          workspaceId: contextWorkspaceId,
          type: 'browser.visited',
          actor: memberActor(visitorId),
          payload: { chatId: visitedChatId, memberId: visitorId, url },
        })
      },
    },
    publicChats: {
      chats: async (readerId) => {
        const rows = await tx.run(
          publicChatsReadableBy(readerId)(zql.chats).related('messages', (messages) =>
            conversationMessages(messages).orderBy('seq', 'desc').limit(1),
          ),
        )
        return rows.map((row) => ({
          id: chatId(row.id),
          name: row.name,
          type: row.type,
          lastMessageAt: dateOrNull(row.messages[0]?.createdAt ?? null),
        }))
      },
      search: async (readerId, { needle, chatId: searchedChatId }, limit) => {
        const matching = conversationMessages(zql.messages.where('workspaceId', contextWorkspaceId))
          .where(({ or, cmp }) =>
            or(...caseVariantsOf(needle).map((variant) => cmp('body', 'ILIKE', `%${likeEscaped(variant)}%`))),
          )
          .whereExists('chat', publicChatsReadableBy(readerId))
        const rows = await tx.run(
          (searchedChatId ? matching.where('chatId', searchedChatId) : matching)
            .orderBy('createdAt', 'desc')
            .limit(limit),
        )
        return rows.map((row) => toPublicChatMessage(row, 0))
      },
      messages: async ({ chatId: readChatId, beforeId, threadRootId }, limit) => {
        const inChat = conversationMessages(
          zql.messages.where('workspaceId', contextWorkspaceId).where('chatId', readChatId),
        )
        const before = beforeId ? await tx.run(inChat.where('id', beforeId).one()) : undefined
        if (beforeId && !before) return undefined
        const inPart = threadRootId
          ? inChat.where(({ or, cmp }) => or(cmp('id', threadRootId), cmp('threadRootId', threadRootId)))
          : inChatFlow(inChat)
        const rows = await tx.run(
          (before ? inPart.where('seq', '<', before.seq) : inPart)
            .orderBy('seq', 'desc')
            .limit(limit)
            .related('threadReplies', conversationMessages),
        )
        return rows.toReversed().map((row) => toPublicChatMessage(row, threadRootId ? 0 : row.threadReplies.length))
      },
    },
    routing: {
      chatRouting: async (id) => {
        const row = await chatRoutingOf(tx, contextWorkspaceId, id)
        if (!row) throw new ChatNotFound(id)
        return { ...row, ownerId: row.ownerId === null ? null : memberId(row.ownerId) }
      },
      reachableModels: (id) => memberModelsOf(tx, contextWorkspaceId, id),
      listedModels: listedModelsOf,
      allowsModel: async (model) => isAllowedModel(await aiProviderAllowListOf(tx, contextWorkspaceId), model),
      update: (id, fields) =>
        tx.mutate.chats.update({
          workspaceId: contextWorkspaceId,
          id,
          ...(fields as Partial<{ subagentPolicy: 'auto' | 'same_as_main'; harness: HarnessId | null }>),
        }),
      setAgentModel: async (id, model, reasoningEffort) => {
        await setChatAgentModel(tx, contextWorkspaceId, id, model, reasoningEffort)
      },
      record: async (decision) => {
        await insertRoutingDecision(tx, { workspaceId: contextWorkspaceId, ...decision })
      },
    },
    devLoop: {
      settings: async () =>
        devLoopSettingsFrom((await tx.run(zql.workspaces.where('workspaceId', contextWorkspaceId).one()))?.devLoop),
      costSince: (id, since) => modelCallCostSince(tx, contextWorkspaceId, id, since),
      enqueue: (job, payload, delayMilliseconds) => enqueue(job, payload, delayMilliseconds),
    },
    toolCalls: {
      record: async (call) => {
        await insertToolCall(tx, { workspaceId: contextWorkspaceId, ...call })
      },
      githubAccessOf: async (memberOfChat) => {
        const membership = await activeMembershipOf(memberOfChat)
        const accessRows = await tx.run(
          zql.connectionAccess.where('workspaceId', contextWorkspaceId).where('connectionId', githubConnectionId),
        )
        const approvals = await tx.run(
          zql.toolApprovals
            .where('workspaceId', contextWorkspaceId)
            .where('userId', memberOfChat)
            .where('connectionId', githubConnectionId)
            .one(),
        )
        return {
          holder: membership && { memberId: memberOfChat, roleId: membership.role },
          accessRows,
          approvals: approvals && {
            connectionId: githubConnectionId,
            serverApproval: approvals.serverApproval,
            toolApprovals: approvals.toolApprovals,
          },
        }
      },
    },
    delegations: {
      start: async (delegation) => {
        await insertDelegation(tx, { workspaceId: contextWorkspaceId, ...delegation, status: 'running' })
      },
      update: async (id, fields) => {
        await setDelegationFields(tx, contextWorkspaceId, id, fields)
      },
      stopRunning: (id, promptId) => stopRunningDelegations(tx, contextWorkspaceId, id, promptId),
      running: async () =>
        (await runningDelegationsIn(tx, contextWorkspaceId)).map((row) => ({ ...row, chatId: chatId(row.chatId) })),
      runningOfTokenHash: async (hostId, tokenHash) => {
        const found = await runningDelegationOfTokenHash(tx, contextWorkspaceId, hostId, tokenHash)
        return found && { chatId: chatId(found.chatId), id: found.id, promptId: messageId(found.promptId) }
      },
    },
    readMarkers: {
      markNewestRead: async (id, readerId) => {
        await lockChat(tx, contextWorkspaceId, id)
        const stored = await tx.run(
          zql.readMarkers.where('workspaceId', contextWorkspaceId).where('userId', readerId).where('chatId', id).one(),
        )
        const marker = { workspaceId: contextWorkspaceId, userId: readerId, chatId: id }
        await advanceReadMarker(await newestInChat(id), stored, (lastReadSeq) =>
          tx.location === 'server'
            ? advanceChatReadMarker(tx, { ...marker, lastReadSeq })
            : tx.mutate.readMarkers.upsert({ ...marker, lastReadSeq }),
        )
      },
      markThreadRead: async (id, threadRootId, readerId) => {
        const thread = { workspaceId: contextWorkspaceId, chatId: id, threadRootId }
        const newestReply = await tx.run(
          zql.messages
            .where('workspaceId', contextWorkspaceId)
            .where('chatId', id)
            .where('threadRootId', threadRootId)
            .orderBy('seq', 'desc')
            .one(),
        )
        const stored = await tx.run(
          zql.threadReadMarkers
            .where('workspaceId', contextWorkspaceId)
            .where('userId', readerId)
            .where('threadRootId', threadRootId)
            .one(),
        )
        await advanceReadMarker(newestReply, stored, (lastReadSeq) =>
          tx.location === 'server'
            ? advanceThreadReadMarker(tx, { ...thread, userId: readerId, lastReadSeq })
            : tx.mutate.threadReadMarkers.upsert({ ...thread, userId: readerId, lastReadSeq }),
        )
      },
    },
    chats: {
      get: async (id) => {
        const row = await tx.run(zql.chats.where('workspaceId', contextWorkspaceId).where('id', id).one())
        if (!row) throw new ChatNotFound(id)
        return {
          workspaceId: workspaceId(row.workspaceId),
          name: row.name,
          type: row.type,
          visibility: row.visibility,
          harness: row.harness ?? null,
          ownerId: row.ownerUserId ? memberId(row.ownerUserId) : null,
          localSession: row.localSession ?? null,
          repository: row.repository ?? null,
          baseBranch: row.baseBranch ?? null,
          gitBranch: row.gitBranch ?? null,
          toolServersOff: row.toolServersOff ?? [],
          isOwnerRemoved: await isOwnerRemoved(tx, contextWorkspaceId, row.ownerUserId),
          archived: row.archived,
        }
      },
      ...chatPermissionsOf(tx, contextWorkspaceId),
      join: async (id, member) => {
        if (!(await participantRow(id, member)))
          await changeParticipant({
            type: 'member.joined',
            chatId: id,
            memberId: member,
            roleId: 'prompter',
            actorId: member,
          })
      },
      roleOf: async (id, member) => (await participantRow(id, member))?.roleId,
      role: async (roleId) => {
        const row = await tx.run(zql.chatRoles.where('workspaceId', contextWorkspaceId).where('id', roleId).one())
        return row && { ...row, permissions: row.permissions as ChatPermission[] }
      },
      changeParticipant,
      recordRuntimeOrigin: (origin) => tx.mutate.runtimeOrigins.insert({ workspaceId: contextWorkspaceId, ...origin }),
      recordPush: async ({ chatId: id, actor, branch, head }) => {
        if (tx.location === 'server')
          await appendChatEvent(tx, {
            workspaceId: contextWorkspaceId,
            chatId: id,
            type: 'branch.pushed',
            actor,
            payload: { branch, head },
            createdAt: new Date(),
          })
      },
      startBranch: async ({ chatId: id, actor, branch, baseBranch, head }) => {
        await tx.mutate.chats.update({
          workspaceId: contextWorkspaceId,
          id,
          gitBranch: branch,
          startBranch: baseBranch,
        })
        if (tx.location === 'server')
          await appendChatEvent(tx, {
            workspaceId: contextWorkspaceId,
            chatId: id,
            type: 'branch.started',
            actor,
            payload: { branch, baseBranch, head },
            createdAt: new Date(),
          })
      },
      localSessionsAllowed: async () =>
        (await tx.run(zql.workspaces.where('workspaceId', contextWorkspaceId).one()))?.localSessions ?? true,
      setupCommandOf: async (repository) =>
        setupCommandOf(
          setupCommandsFrom(
            (await tx.run(zql.workspaces.where('workspaceId', contextWorkspaceId).one()))?.setupCommands,
          ),
          repository,
        ),
      hasAgentSession: async (id) =>
        Boolean(
          (await tx.run(zql.chats.where('workspaceId', contextWorkspaceId).where('id', id).one()))?.agentTurnMessageId,
        ) ||
        (await tx.run(
          zql.messages
            .where('workspaceId', contextWorkspaceId)
            .where('chatId', id)
            .where('kind', 'IN', agentActivityKinds)
            .where('authorId', 'IS', null)
            .orderBy('seq', 'asc')
            .one(),
        )) !== undefined ||
        (await lastAgentEvent(tx, contextWorkspaceId, id)) !== undefined,
      isSessionStartPending: (id) => isSessionStartPending(tx, contextWorkspaceId, id),
      dropRuntime: (id) => removeChatRuntimeOnServer(tx, contextWorkspaceId, id),
      stopRuntime: (id) => stopChatRuntimeOnServer(tx, contextWorkspaceId, id),
      hasMachine: async (id) =>
        (await tx.run(
          zql.runtimeHosts
            .where('workspaceId', contextWorkspaceId)
            .where('ownerId', id)
            .where('removedAt', 'IS', null)
            .one(),
        )) !== undefined,
      setToolServersOff: (id, servers) =>
        tx.mutate.chats.update({ workspaceId: contextWorkspaceId, id, toolServersOff: [...servers] }),
    },
  }
  return transactorOver(tx, unitOfWork)
}

export const createTransactingZeroTransactor = (transact: Transact, workspaceId: WorkspaceId): ConversationTransactor =>
  transactingTransactor(transact, (tx) => createZeroTransactor(tx, workspaceId))
