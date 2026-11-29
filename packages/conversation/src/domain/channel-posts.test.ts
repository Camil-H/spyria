import { expect, test } from 'bun:test'
import { chatId, messageId } from '@spyria/kernel'
import { channelPostOf, postedTextOf } from './channel-posts.ts'

test('a post names its channel and text, trimmed, and a thread only when one is given', () => {
  expect(channelPostOf({ chatId: ' chat-general ', text: ' Shipped \n' })).toEqual({
    chatId: chatId('chat-general'),
    text: 'Shipped',
    threadRootId: null,
  })
  expect(channelPostOf({ chatId: 'chat-general', text: 'Shipped', threadId: 'message-root' })).toEqual({
    chatId: chatId('chat-general'),
    text: 'Shipped',
    threadRootId: messageId('message-root'),
  })
})

test('a post without a channel or with a blank text is refused', () => {
  expect(channelPostOf(undefined)).toEqual({ refusal: 'Give the id of the channel to post in' })
  expect(channelPostOf({ chatId: 'chat-general', text: '  ' })).toEqual({ refusal: 'Give the text of the message' })
  expect(channelPostOf({ chatId: 'chat-general', text: 42 })).toEqual({ refusal: 'Give the text of the message' })
})

test('the agent tells whether it posted or replied in a thread, and as whom', () => {
  const post = { chatId: chatId('chat-general'), text: 'Shipped', threadRootId: null }
  expect(postedTextOf('Alice', post, messageId('message-1'))).toBe(
    'Posted in the channel as Agent from Alice (message id message-1)',
  )
  expect(postedTextOf('Alice', { ...post, threadRootId: messageId('message-root') }, messageId('m-2'))).toBe(
    'Replied in the thread as Agent from Alice (message id m-2)',
  )
})
