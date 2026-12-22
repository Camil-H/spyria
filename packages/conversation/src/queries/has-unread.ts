import type { Snapshot } from '@spyria/db'
import type { ChatId, MemberId, MessageId, WorkspaceId } from '@spyria/kernel'
import { isInChatFlow } from '../domain/history.ts'

const unreadChatKeysBySnapshot = new WeakMap<Snapshot, { memberId: MemberId; chatKeys: ReadonlySet<string> }>()

const unreadFollowedThreadRepliesOf = (snapshot: Snapshot, memberId: MemberId) => {
  const lastReadSeqByThread = new Map(
    snapshot.threadReadMarkers
      .filter((marker) => marker.memberId === memberId)
      .map((marker) => [`${marker.workspaceId}/${marker.threadRootId}`, marker.lastReadSeq]),
  )
  return snapshot.followedThreadReplies.filter(
    (reply) => reply.seq > (lastReadSeqByThread.get(`${reply.workspaceId}/${reply.threadRootId}`) ?? 0),
  )
}

const unreadChatKeysOf = (snapshot: Snapshot, memberId: MemberId) => {
  const cached = unreadChatKeysBySnapshot.get(snapshot)
  if (cached?.memberId === memberId) return cached.chatKeys
  const lastReadSeqByChat = new Map(
    snapshot.readMarkers
      .filter((marker) => marker.memberId === memberId)
      .map((marker) => [`${marker.workspaceId}/${marker.chatId}`, marker.lastReadSeq]),
  )
  const chatKeys = new Set<string>()
  for (const message of snapshot.latestMessages) {
    const chatKey = `${message.workspaceId}/${message.chatId}`
    if (
      message.seq > (lastReadSeqByChat.get(chatKey) ?? 0) &&
      message.kind !== 'step' &&
      message.kind !== 'notice' &&
      message.deletedAt === null &&
      isInChatFlow(message) &&
      message.authorId !== memberId
    )
      chatKeys.add(chatKey)
  }
  for (const reply of unreadFollowedThreadRepliesOf(snapshot, memberId))
    chatKeys.add(`${reply.workspaceId}/${reply.chatId}`)
  unreadChatKeysBySnapshot.set(snapshot, { memberId, chatKeys })
  return chatKeys
}

export const hasUnread = (workspaceId: WorkspaceId, chatId: ChatId, memberId: MemberId) => (snapshot: Snapshot) =>
  unreadChatKeysOf(snapshot, memberId).has(`${workspaceId}/${chatId}`)

export const getOldestUnreadThreadReply =
  (workspaceId: WorkspaceId, chatId: ChatId, memberId: MemberId) =>
  (snapshot: Snapshot): MessageId | null =>
    unreadFollowedThreadRepliesOf(snapshot, memberId)
      .filter((reply) => reply.workspaceId === workspaceId && reply.chatId === chatId)
      .toSorted((first, second) => first.seq - second.seq)[0]?.id ?? null
