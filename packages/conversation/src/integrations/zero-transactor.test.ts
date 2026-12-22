import { expect, test } from 'bun:test'
import { chatId, memberActor, memberId, messageId, workspaceId } from '@spyria/kernel'
import type { Message } from '../domain/message.ts'
import { createZeroTransactor } from './zero-transactor.ts'

const acme = workspaceId('workspace-acme')
const alice = memberId('member-alice')
const sent: Message = {
  id: messageId('message-sent'),
  workspaceId: acme,
  chatId: chatId('chat-general'),
  kind: 'member',
  authorId: alice,
  body: 'Hello' as Message['body'],
  attachments: [],
  step: null,
  createdAt: new Date('2026-12-22T10:00:00.000Z'),
  editedAt: null,
  pickedUpAt: null,
  replyToId: null,
  threadRootId: null,
  quotedMessageId: null,
  status: 'live',
}

const browserTransaction = () => {
  const inserted: Record<string, unknown>[] = []
  const tx = {
    location: 'client',
    reason: 'optimistic',
    run: async () => undefined,
    mutate: { messages: { insert: async (row: Record<string, unknown>) => void inserted.push(row) } },
  }
  return { tx, inserted }
}

test.each([
  ['a message the member sends', 'record'],
  ['a message the browser projects', 'project'],
] as const)(
  '%s is inserted in the browser marked as shown, so the message queries keep it before the server answers',
  async (_, write) => {
    const { tx, inserted } = browserTransaction()
    await createZeroTransactor(tx as never, acme).run(({ messages }) =>
      write === 'record'
        ? messages.record({ type: 'message.posted', actor: memberActor(alice), message: sent })
        : messages.project(sent, 1),
    )
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ id: sent.id, seq: 1, hidden: false, originalHidden: false })
  },
)
