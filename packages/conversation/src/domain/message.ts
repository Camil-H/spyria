import type { Actor, ChatId, ChatVisibility, HarnessId, MemberId, MessageId, WorkspaceId } from '@spyria/kernel'
import type { StoredStep } from './agent-steps.ts'
import type { Attachment } from './attachments.ts'
import { devLoopAuthorName, isDevLoopPrompt } from './dev-loop.ts'
import {
  ChatArchived,
  ChatFrozen,
  InvalidQuotedMessage,
  InvalidThreadRoot,
  MessageDeleted,
  NoThreadsInRuntimeChat,
  NotMessageAuthor,
} from './errors.ts'
import type { MessageBody } from './message-body.ts'

type MessageFields = Readonly<{
  id: MessageId
  workspaceId: WorkspaceId
  chatId: ChatId
  kind: 'member' | 'agent' | 'step' | 'notice'
  authorId: MemberId | null
  body: MessageBody
  attachments: readonly Attachment[]
  step: StoredStep | null
  createdAt: Date
  editedAt: Date | null
  pickedUpAt: Date | null
  replyToId: MessageId | null
  threadRootId: MessageId | null
  quotedMessageId: MessageId | null
}>

type LiveMessage = MessageFields & Readonly<{ status: 'live' }>
type DeletedMessage = MessageFields & Readonly<{ status: 'deleted'; deletedAt: Date }>
export type Message = LiveMessage | DeletedMessage

export type MessageChange = Readonly<{
  type:
    | 'message.posted'
    | 'message.replied'
    | 'message.edited'
    | 'message.deleted'
    | 'message.step_changed'
    | 'message.picked_up'
    | 'message.requeued'
  actor: Actor
  message: Message
}>

export type ConversationChat = Readonly<{
  workspaceId: WorkspaceId
  name: string
  type: 'channel' | 'runtime'
  visibility: ChatVisibility
  harness: HarnessId | null
  ownerId: MemberId | null
  localSession: boolean | null
  repository: string | null
  baseBranch: string | null
  gitBranch: string | null
  toolServersOff: readonly string[]
  isOwnerRemoved: boolean
  archived: boolean
}>

export const agentActivityKinds: readonly Message['kind'][] = ['agent', 'step']
export const isAgentActivity = (message: Pick<Message, 'kind' | 'authorId'>) =>
  agentActivityKinds.includes(message.kind) && message.authorId === null

export const isFrozen = (chat: Pick<ConversationChat, 'type' | 'isOwnerRemoved'>) =>
  chat.type === 'runtime' && chat.isOwnerRemoved

export const showsConversation = (chat: Readonly<{ archived: boolean }>) => !chat.archived

export const requireUnarchivedChat = (chat: Pick<ConversationChat, 'archived'>) => {
  if (chat.archived) throw new ChatArchived()
}

export const requireOpenChat = (chat: Pick<ConversationChat, 'type' | 'isOwnerRemoved' | 'archived'>) => {
  requireUnarchivedChat(chat)
  if (isFrozen(chat)) throw new ChatFrozen()
}

export const isChangeableBy = (
  message: Readonly<{ kind: string; authorId: MemberId | null; step?: Readonly<{ type: string }> | null }>,
  memberId: MemberId,
) => message.kind === 'member' && message.authorId === memberId && !isDevLoopPrompt(message)

const changeableBy = (message: Message, memberId: MemberId): LiveMessage => {
  if (!isChangeableBy(message, memberId)) throw new NotMessageAuthor()
  if (message.status === 'deleted') throw new MessageDeleted()
  return message
}

export const editedMessage = (message: Message, editorId: MemberId, body: MessageBody, at: Date): LiveMessage => ({
  ...changeableBy(message, editorId),
  body,
  editedAt: at,
})

export const deletedMessage = (message: Message, deleterId: MemberId, at: Date): DeletedMessage => ({
  ...changeableBy(message, deleterId),
  status: 'deleted',
  attachments: [],
  deletedAt: at,
})

export const isThreadRootOf = (chatId: ChatId, root: Message | undefined): root is LiveMessage =>
  root !== undefined && root.chatId === chatId && root.threadRootId === null && root.status === 'live'

export const threadRootOf = (chat: ConversationChat, chatId: ChatId, root: Message | undefined) => {
  if (chat.type !== 'channel') throw new NoThreadsInRuntimeChat()
  if (!isThreadRootOf(chatId, root)) throw new InvalidThreadRoot()
  return root.id
}

export const quotableKinds: readonly Message['kind'][] = ['member', 'agent']

export const quotedMessageOf = (chatId: ChatId, quoted: Message | undefined) => {
  if (!quoted || quoted.chatId !== chatId || quoted.status === 'deleted' || !quotableKinds.includes(quoted.kind))
    throw new InvalidQuotedMessage()
  return quoted.id
}

export const newMessage = (
  fields: Pick<
    MessageFields,
    'id' | 'workspaceId' | 'chatId' | 'kind' | 'authorId' | 'body' | 'createdAt' | 'replyToId'
  > &
    Partial<Pick<MessageFields, 'step' | 'threadRootId' | 'quotedMessageId' | 'attachments'>>,
): LiveMessage => ({
  step: null,
  threadRootId: null,
  quotedMessageId: null,
  attachments: [],
  ...fields,
  editedAt: null,
  pickedUpAt: null,
  status: 'live',
})

export const agentNameOf = (prompterName: string) => `Agent from ${prompterName}`

export const authorNameOf = <Id extends string>(
  message: Readonly<{ kind: string; authorId: Id | null; step?: Readonly<{ type: string }> | null }>,
  memberName: (memberId: Id) => string,
) => {
  if (isDevLoopPrompt(message)) return devLoopAuthorName
  if (!message.authorId) return 'Agent'
  return message.kind === 'agent' ? agentNameOf(memberName(message.authorId)) : memberName(message.authorId)
}
