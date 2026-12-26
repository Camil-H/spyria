import { type MemberId, type MessageId, memberActor, requireChatPermission } from '@spyria/kernel'
import type { ConversationTransactor } from '../contracts/transactor.ts'
import { editedMessage, requireUnarchivedChat } from '../domain/message.ts'
import { MemberMessageBody } from '../domain/message-body.ts'
import { requireQueuedIfPrompt } from './queued-prompts.ts'

type Dependencies = { transactor: ConversationTransactor }
type Input = { messageId: MessageId; editorId: MemberId; text: string }

export const editMessage = ({ transactor }: Dependencies, { messageId, editorId, text }: Input) =>
  transactor.run(async (unitOfWork) => {
    const message = await unitOfWork.messages.lockKept(messageId)
    await requireChatPermission(unitOfWork.chats, message.chatId, editorId, 'chat.post')
    requireUnarchivedChat(await unitOfWork.chats.get(message.chatId))
    const edited = editedMessage(
      message,
      editorId,
      MemberMessageBody(text, { allowsBlank: message.attachments.length > 0 }),
      new Date(),
    )
    await requireQueuedIfPrompt(unitOfWork, message)
    await unitOfWork.messages.record({ type: 'message.edited', actor: memberActor(editorId), message: edited })
  })
