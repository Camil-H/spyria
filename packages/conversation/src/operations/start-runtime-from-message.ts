import { type ChatId, can, isDirectChat, type MemberId, type MessageId, requireChatPermission } from '@spyria/kernel'
import type { RuntimeChatStarter } from '../contracts/runtime-chat-starter.ts'
import type { ConversationTransactor } from '../contracts/transactor.ts'
import { AgentsNeverInDirectChats, MessageDeleted, MessageNotFound, RuntimeOnlyFromChannel } from '../domain/errors.ts'
import { chatNameFrom } from '../domain/message-body.ts'
import { channelThreadHeaderOf } from '../domain/seed-message.ts'
import { seedRuntimeChat } from './seed-runtime-chat.ts'

type Dependencies = { transactor: ConversationTransactor; runtimeChatStarter: RuntimeChatStarter }
type Input = { id: string; chatId: ChatId; messageId: MessageId; memberId: MemberId }

export const startRuntimeFromMessage = (
  { transactor, runtimeChatStarter }: Dependencies,
  { id, chatId, messageId, memberId }: Input,
) =>
  transactor.run(async (unitOfWork) => {
    const { messages, chats } = unitOfWork
    const source = await messages.findKept(messageId)
    if (!source) throw new MessageNotFound(messageId)
    await requireChatPermission(chats, source.chatId, memberId, 'chat.read')
    if (source.status === 'deleted') throw new MessageDeleted()
    const sourceChat = await chats.get(source.chatId)
    if (sourceChat.type !== 'channel') throw new RuntimeOnlyFromChannel()
    if (isDirectChat(sourceChat)) throw new AgentsNeverInDirectChats()
    const rootId = source.threadRootId ?? source.id
    const thread = await messages.thread(source.chatId, rootId)
    await seedRuntimeChat(unitOfWork, runtimeChatStarter, {
      id,
      workspaceId: source.workspaceId,
      chatId,
      sourceChatId: source.chatId,
      name: chatNameFrom(source.body, source.attachments[0]?.name),
      memberId,
      header: channelThreadHeaderOf(sourceChat.name),
      quoted: thread,
      branch: { workingBranch: null, startBranch: null },
    })
    await chats.recordRuntimeOrigin({
      runtimeChatId: chatId,
      chatId: source.chatId,
      messageId: rootId,
      startedBy: memberId,
    })
    const otherAuthorIds = new Set(
      thread.flatMap(({ authorId, status }) =>
        authorId && authorId !== memberId && status === 'live' ? [authorId] : [],
      ),
    )
    for (const authorId of otherAuthorIds)
      if (can(await chats.permissions(source.chatId, authorId), 'chat.read'))
        await chats.changeParticipant({
          type: 'member.invited',
          chatId,
          memberId: authorId,
          roleId: 'reader',
          actorId: memberId,
        })
  })
