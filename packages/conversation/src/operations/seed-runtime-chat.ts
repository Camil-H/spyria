import { type ChatId, type MemberId, memberActor, messageId as toMessageId, type WorkspaceId } from '@spyria/kernel'
import type { MemberDirectory } from '../contracts/repositories.ts'
import type { RuntimeChatStarter } from '../contracts/runtime-chat-starter.ts'
import type { UnitOfWork } from '../contracts/transactor.ts'
import { carriedAttachmentsOf, requireWorkspaceRoomFor } from '../domain/attachments.ts'
import { authorNameOf, type Message, newMessage } from '../domain/message.ts'
import { seedAttachmentsOf, seedMessageBodyOf } from '../domain/seed-message.ts'

type Seed = {
  id: string
  workspaceId: WorkspaceId
  chatId: ChatId
  sourceChatId: ChatId
  name: string
  memberId: MemberId
  header: string
  quoted: readonly Message[]
  workingBranch: string | null
}

const quotedMessagesOf = async (members: MemberDirectory, messages: readonly Message[]) => {
  const memberName = await members.displayNamesOf([
    ...new Set(messages.flatMap(({ authorId }) => (authorId ? [authorId] : []))),
  ])
  return messages.map((message) => ({
    ...message,
    authorName: authorNameOf(message, memberName),
  }))
}

const totalSizeOf = (attachments: readonly { size: number }[]) =>
  attachments.reduce((total, { size }) => total + size, 0)

export const seedRuntimeChat = async (
  { messages, members, attachments }: UnitOfWork,
  runtimeChatStarter: RuntimeChatStarter,
  { id, workspaceId, chatId, sourceChatId, name, memberId, header, quoted, workingBranch }: Seed,
) => {
  const seedId = toMessageId(id)
  const quotedMessages = await quotedMessagesOf(members, quoted)
  const carried = carriedAttachmentsOf(seedId, seedAttachmentsOf(quotedMessages))
  if (carried.length > 0) requireWorkspaceRoomFor(totalSizeOf(carried), await attachments.storedBytes(memberId))
  await runtimeChatStarter.start({ id: chatId, sourceChatId, name, ownerId: memberId, workingBranch })
  await messages.record({
    type: 'message.posted',
    actor: memberActor(memberId),
    message: newMessage({
      id: seedId,
      workspaceId,
      chatId,
      kind: 'member',
      authorId: memberId,
      body: seedMessageBodyOf(header, quotedMessages),
      attachments: carried.map(({ sourceId, ...attachment }) => attachment),
      createdAt: new Date(),
      replyToId: seedId,
    }),
  })
  await attachments.carry({ sourceChatId, chatId, messageId: seedId, uploaderId: memberId, attachments: carried })
}
