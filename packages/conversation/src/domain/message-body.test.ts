import { expect, test } from 'bun:test'
import { BlankMessageBody, MessageTooLong } from './errors.ts'
import { chatNameFrom, MemberMessageBody, MessageBody, maximumMemberTextLength } from './message-body.ts'

test.each([
  ['  Hello  ', 'Hello', 'Hello'],
  ['Thanks, glad to be here.', 'Thanks, glad to be here.', 'Thanks, glad to be here.'],
  ['  Fix the bug  \nwith details', 'Fix the bug  \nwith details', 'Fix the bug'],
  ['x'.repeat(70), 'x'.repeat(70), `${'x'.repeat(60)}…`],
])('MessageBody(%p) is %p and names a chat %p', (text, body, chatName) => {
  expect(String(MessageBody(text))).toBe(body)
  expect(chatNameFrom(MessageBody(text))).toBe(chatName)
})

test('MessageBody rejects blank values', () => {
  expect(() => MessageBody('  \n ')).toThrow(BlankMessageBody)
})

test('a blank body is allowed only when asked, for a message that carries attachments', () => {
  expect(String(MessageBody('  ', { allowsBlank: true }))).toBe('')
  expect(chatNameFrom(MessageBody('', { allowsBlank: true }), 'photo.png')).toBe('photo.png')
})

test('a member writes up to the maximum length, one character more is refused and the refusal says the limit', () => {
  expect(String(MemberMessageBody('x'.repeat(maximumMemberTextLength)))).toHaveLength(maximumMemberTextLength)
  expect(() => MemberMessageBody('x'.repeat(maximumMemberTextLength + 1))).toThrow(
    new MessageTooLong(maximumMemberTextLength),
  )
  expect(new MessageTooLong(maximumMemberTextLength).message).toBe('A message can hold up to 100,000 characters')
})
