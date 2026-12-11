import { expect, test } from 'bun:test'
import { acme, alice, createMockSnapshot, lee, type MessageRow } from '@spyria/db'
import { chatId, messageId } from '@spyria/kernel'
import { isAgentWaitingOn } from './get-agent-status.ts'

const invoiceBug = chatId('chat-invoice-bug')

const withLatestStep = (step: MessageRow['step']) => {
  const snapshot = createMockSnapshot()
  return {
    ...snapshot,
    latestAgentActivity: [
      {
        id: messageId('message-question'),
        workspaceId: acme,
        chatId: invoiceBug,
        seq: 1,
        kind: 'step',
        authorId: null,
        body: 'question',
        attachments: [],
        step,
        replyToId: null,
        threadRootId: null,
        quotedMessageId: null,
        createdAt: '2026-10-01T09:00:00.000Z',
        editedAt: null,
        deletedAt: null,
        pickedUpAt: null,
        needsReply: false,
      } satisfies MessageRow,
    ],
  }
}

test('an open question waits on the owner who may prompt, not on a reader of the chat', () => {
  const snapshot = withLatestStep({ type: 'question', questionId: 'question-1', kind: 'question' })
  expect(isAgentWaitingOn(acme, invoiceBug, alice)(snapshot)).toBe(true)
  expect(isAgentWaitingOn(acme, invoiceBug, lee)(snapshot)).toBe(false)
})

test('an approval waits only on its answerer', () => {
  const snapshot = withLatestStep({
    type: 'question',
    questionId: 'question-1',
    kind: 'approval',
    approval: { answererId: lee },
  })
  expect(isAgentWaitingOn(acme, invoiceBug, lee)(snapshot)).toBe(true)
  expect(isAgentWaitingOn(acme, invoiceBug, alice)(snapshot)).toBe(false)
})
