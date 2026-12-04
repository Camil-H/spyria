import type { ChatId, MessageId } from '@spyria/kernel'
import { agentNameOf } from './message.ts'

type Refusal = { refusal: string }

export type ChannelPost = Readonly<{ chatId: ChatId; text: string; threadRootId: MessageId | null }>

export const postMessageTool = {
  name: 'post_message',
  description:
    'Post a message in a channel, or reply in one of its threads, for the member who prompted you. It appears as "Agent from" that member, and only in channels they can post in. Find public channels and thread ids with list_public_chats and read_public_chat.',
  inputSchema: {
    type: 'object',
    required: ['chatId', 'text'],
    properties: {
      chatId: { type: 'string', description: 'The id of the channel' },
      text: { type: 'string', description: 'The message, in Markdown' },
      threadId: { type: 'string', description: "The id of a thread's first message: reply in that thread" },
    },
  },
}

export const noChannelRefusal = 'No channel the member who prompted can see has this id'
export const notAChannelRefusal = 'Messages are posted in channels only, not in AI chats'
export const readOnlyChannelRefusalOf = (prompterName: string) => `${prompterName} can only read this channel`
export const closedChannelRefusal = 'This channel is archived'
export const noThreadRefusal = 'No thread of this channel starts with the message given in threadId'

const textArgumentOf = (input: unknown, name: string) => {
  const value = (input as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' ? value.trim() : ''
}

export const channelPostOf = (input: unknown): ChannelPost | Refusal => {
  const chatId = textArgumentOf(input, 'chatId') as ChatId
  if (!chatId) return { refusal: 'Give the id of the channel to post in' }
  const text = textArgumentOf(input, 'text')
  if (!text) return { refusal: 'Give the text of the message' }
  return { chatId, text, threadRootId: (textArgumentOf(input, 'threadId') || null) as MessageId | null }
}

export const postedTextOf = (prompterName: string, post: ChannelPost, id: MessageId) =>
  `${post.threadRootId ? 'Replied in the thread' : 'Posted in the channel'} as ${agentNameOf(prompterName)} (message id ${id})`
