import { messageId } from '@spyria/kernel'
import type { ConversationMessage } from './get-conversation.ts'

export const conversationMessageOf = (fields: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: messageId('message-root'),
  kind: 'member',
  authorName: 'Alice',
  authorAvatar: null,
  authorMemberId: null,
  createdAt: new Date('2026-10-01T09:00:00.000Z'),
  body: '',
  attachments: [],
  step: null,
  replyToId: null,
  isOriginalHidden: false,
  canEdit: false,
  isQueued: false,
  isDeleted: false,
  isEdited: false,
  isRunning: false,
  canReply: false,
  isOnViewersPrompt: false,
  canQuote: false,
  quote: null,
  thread: null,
  runtimes: [],
  ...fields,
})
