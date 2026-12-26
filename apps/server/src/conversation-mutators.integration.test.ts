import { expect, test } from 'bun:test'
import { createApp } from './app.ts'
import { createRateLimiter, rateBudgets } from './rate-limits.ts'
import {
  acme,
  alice,
  aliceInAcme,
  bob,
  bobInAcme,
  countOf,
  failedWith,
  globex,
  isBlockedBy,
  jobsOf,
  messageRow,
  newChat,
  openSharedTestApp,
  requestMutation,
  sendTo,
  succeeded,
  testAuthSettings,
  waitFor,
  waitingOnLock,
} from './testing/testing.ts'

const { database, resultOf, eventsOf, changesOf, chatRow } = await openSharedTestApp()

test('sendMessage in a channel appends a posted event and the projection at the next seq, without a job', async () => {
  const before = Date.now()
  expect(await sendTo(aliceInAcme, 'chat-welcome', 'message-sent', '  Hello  ')).toEqual(succeeded)
  const message = await messageRow('message-sent')
  expect(message).toMatchObject({ chatId: 'chat-welcome', seq: 4, kind: 'member', authorId: alice, body: 'Hello' })
  expect(message?.createdAt.getTime()).toBeGreaterThanOrEqual(before)
  expect((await eventsOf('chat-welcome')).at(-1)).toMatchObject({
    id: 'message-sent',
    seq: 4,
    type: 'message.posted',
    actor: alice,
    payload: { kind: 'member', body: 'Hello', replyToId: null },
  })
  expect(await jobsOf('message-sent')).toEqual([])
})

test('sendMessage in a runtime chat enqueues one agent prompt job in the same transaction', async () => {
  expect(await sendTo(aliceInAcme, 'chat-invoice-bug', 'message-to-agent', 'Fix it')).toEqual(succeeded)
  expect(await messageRow('message-to-agent')).toMatchObject({ seq: 6, replyToId: null })
  expect(await jobsOf('message-to-agent')).toMatchObject([
    { workspaceId: acme, type: 'agent.prompt', attempts: 0, state: 'queued' },
  ])
})

test('editMessage and deleteMessage append events and edit the projection, and a deletion blanks the body in the row and in the earlier events, keeping the last text only for the audit log', async () => {
  await sendTo(bobInAcme, 'chat-standup', 'message-to-change', 'Draft plan')
  expect(
    await resultOf(bobInAcme, 'conversation.editMessage', {
      workspaceId: acme,
      messageId: 'message-to-change',
      text: 'Final plan',
    }),
  ).toEqual(succeeded)
  expect(await messageRow('message-to-change')).toMatchObject({ body: 'Final plan', deletedAt: null })
  expect((await messageRow('message-to-change'))?.editedAt).not.toBeNull()
  expect(
    await resultOf(bobInAcme, 'conversation.deleteMessage', { workspaceId: acme, messageId: 'message-to-change' }),
  ).toEqual(succeeded)
  expect(await messageRow('message-to-change')).toMatchObject({ seq: 3, body: '' })
  expect((await messageRow('message-to-change'))?.deletedAt).not.toBeNull()
  expect(await changesOf('chat-standup')).toEqual([
    { seq: 1, type: 'chat.created', actor: bob, payload: { name: 'Standup', type: 'channel' } },
    { seq: 2, type: 'message.posted', actor: bob, payload: expect.anything() },
    { seq: 3, type: 'message.posted', actor: bob, payload: expect.objectContaining({ body: '', redacted: true }) },
    {
      seq: 4,
      type: 'message.edited',
      actor: bob,
      payload: { messageId: 'message-to-change', body: '', redacted: true },
    },
    { seq: 5, type: 'message.deleted', actor: bob, payload: { messageId: 'message-to-change' } },
  ])
  expect([
    ...(await database.$client`
      select chat_id as "chatId", body, deleted_by as "deletedBy" from deleted_message_texts
      where message_id = 'message-to-change'`),
  ]).toEqual([{ chatId: 'chat-standup', body: 'Final plan', deletedBy: bob }])
})

test('a message of an archived chat is neither edited nor deleted, and keeps its text', async () => {
  const chat = await newChat({ ownerId: bob, type: 'channel' })
  const messageId = `message-${crypto.randomUUID()}`
  await sendTo(bobInAcme, chat, messageId, 'Decided plan')
  expect(await resultOf(bobInAcme, 'workspace.archiveChat', { workspaceId: acme, chatId: chat })).toEqual(succeeded)
  const archived = failedWith('This chat is archived: its messages can no longer be sent, edited or deleted')
  expect(
    await resultOf(bobInAcme, 'conversation.editMessage', { workspaceId: acme, messageId, text: 'Rewritten' }),
  ).toEqual(archived)
  expect(await resultOf(bobInAcme, 'conversation.deleteMessage', { workspaceId: acme, messageId })).toEqual(archived)
  expect(await messageRow(messageId)).toMatchObject({ body: 'Decided plan', editedAt: null, deletedAt: null })
})

test('an edit waiting on a deletion in progress is refused once it commits, so the message stays deleted and its new text is never stored', async () => {
  const chat = await newChat({ ownerId: bob, type: 'channel' })
  await sendTo(bobInAcme, chat, 'message-deleted-while-edited', 'Draft plan')
  let edit: ReturnType<typeof resultOf> | undefined
  await database.$client.begin(async (deletion) => {
    await deletion`select 1 from chats where workspace_id = ${acme} and id = ${chat} for update`
    await deletion`update messages set body = '', deleted_at = now() where id = 'message-deleted-while-edited'`
    edit = resultOf(bobInAcme, 'conversation.editMessage', {
      workspaceId: acme,
      messageId: 'message-deleted-while-edited',
      text: 'Secret plan',
    })
    await waitFor(() => waitingOnLock(database))
  })

  expect(await edit).toEqual(failedWith('A deleted message cannot be changed'))
  expect((await messageRow('message-deleted-while-edited'))?.deletedAt).not.toBeNull()
  expect(JSON.stringify(await changesOf(chat))).not.toContain('Secret plan')
})

test('markChatRead moves the marker to the newest seq and never backwards', async () => {
  const chat = await newChat({ type: 'channel' })
  expect(await sendTo(aliceInAcme, chat, `message-first-${chat}`, 'First')).toEqual(succeeded)
  expect(await sendTo(aliceInAcme, chat, `message-newest-${chat}`, 'Newest')).toEqual(succeeded)
  const newestSeq = (await messageRow(`message-newest-${chat}`))?.seq
  expect(newestSeq).toBeGreaterThan((await messageRow(`message-first-${chat}`))?.seq ?? Number.POSITIVE_INFINITY)
  const markerOf = (chatId: string) =>
    database.query.readMarkers.findFirst({ where: { chatId, userId: alice } }).then((marker) => marker?.lastReadSeq)
  expect(await resultOf(aliceInAcme, 'conversation.markChatRead', { workspaceId: acme, chatId: chat })).toEqual(
    succeeded,
  )
  expect(await markerOf(chat)).toBe(newestSeq)
  await database.$client`update read_markers set last_read_seq = 99 where chat_id = ${chat} and user_id = ${alice}`
  expect(await resultOf(aliceInAcme, 'conversation.markChatRead', { workspaceId: acme, chatId: chat })).toEqual(
    succeeded,
  )
  expect(await markerOf(chat)).toBe(99)
})

test('markChatRead that read the marker before a newer one committed keeps the newer one instead of moving it back', async () => {
  const chat = await newChat({ type: 'channel' })
  await sendTo(aliceInAcme, chat, `message-${chat}`, 'Hello')
  let read: ReturnType<typeof resultOf> | undefined
  await database.$client.begin(async (newerRead) => {
    const [blocking] = await newerRead<{ pid: number }[]>`select pg_backend_pid() as pid`
    await newerRead`
      insert into read_markers (workspace_id, user_id, chat_id, last_read_seq) values (${acme}, ${alice}, ${chat}, 99)`
    read = resultOf(aliceInAcme, 'conversation.markChatRead', { workspaceId: acme, chatId: chat })
    await waitFor(() => isBlockedBy(database, blocking?.pid))
  })
  expect(await read).toEqual(succeeded)
  expect((await database.query.readMarkers.findFirst({ where: { chatId: chat, userId: alice } }))?.lastReadSeq).toBe(99)
})

test('markChatRead waiting on a message being posted marks that message read once it commits, so a chat left right after it is not unread', async () => {
  const chat = await newChat({ type: 'channel' })
  await sendTo(aliceInAcme, chat, `message-${chat}`, 'Hello')
  let read: ReturnType<typeof resultOf> | undefined
  try {
    await database.$client.begin(async (posting) => {
      const [blocking] = await posting<{ pid: number }[]>`select pg_backend_pid() as pid`
      await posting`select 1 from chats where workspace_id = ${acme} and id = ${chat} for update`
      await posting`
        insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, created_at)
        values (${acme}, ${chat}, ${`message-reply-${chat}`}, 99, 'member', ${bob}, 'Reply', now())`
      read = resultOf(aliceInAcme, 'conversation.markChatRead', { workspaceId: acme, chatId: chat })
      await waitFor(() => isBlockedBy(database, blocking?.pid))
    })
  } finally {
    await read?.catch(() => undefined)
  }
  expect(await read).toEqual(succeeded)
  expect((await database.query.readMarkers.findFirst({ where: { chatId: chat, userId: alice } }))?.lastReadSeq).toBe(99)
})

test('a new runtime chat has no model before its first prompt and the auto policy, stored per chat, with no default model', async () => {
  const routing = (fields: Record<string, unknown>) =>
    resultOf(aliceInAcme, 'conversation.updateChatRouting', { workspaceId: acme, chatId: 'chat-routed', ...fields })
  expect(
    await resultOf(aliceInAcme, 'workspace.createChat', {
      workspaceId: acme,
      id: 'chat-routed',
      name: 'Routed',
      type: 'runtime',
      projectId: null,
    }),
  ).toEqual(succeeded)
  expect(await chatRow('chat-routed')).toMatchObject({ subagentPolicy: 'auto', model: null, reasoningEffort: null })
  expect(await routing({ defaultModel: 'mistral/mistral-small-latest', subagentPolicy: 'same_as_main' })).toEqual(
    succeeded,
  )
  expect(await chatRow('chat-routed')).toMatchObject({ subagentPolicy: 'same_as_main', model: null })
  expect(await chatRow('chat-routed')).not.toHaveProperty('defaultModel')
})

test.each([
  [
    'sendMessage to a chat of another workspace',
    'conversation.sendMessage',
    { id: 'message-x', chatId: 'chat-launch-plan', text: 'Hi' },
    'Chat chat-launch-plan was not found',
  ],
  [
    'editMessage of another workspace',
    'conversation.editMessage',
    { messageId: 'message-general-1', text: 'Taken' },
    'Message message-general-1 was not found',
  ],
  [
    'deleteMessage of another workspace',
    'conversation.deleteMessage',
    { messageId: 'message-general-1' },
    'Message message-general-1 was not found',
  ],
  [
    'startRuntimeFromMessage from another workspace',
    'conversation.startRuntimeFromMessage',
    { id: 'message-y', chatId: 'chat-y', messageId: 'message-general-1' },
    'Message message-general-1 was not found',
  ],
  [
    'editMessage of another member',
    'conversation.editMessage',
    { messageId: 'message-welcome-2', text: 'Taken' },
    'Only the author can change a message',
  ],
  [
    'deleteMessage of another member',
    'conversation.deleteMessage',
    { messageId: 'message-welcome-2' },
    'Only the author can change a message',
  ],
  [
    'a blank message',
    'conversation.sendMessage',
    { id: 'message-blank', chatId: 'chat-welcome', text: '  ' },
    'A message must contain at least one non-blank character',
  ],
  [
    'arguments naming another workspace than the token',
    'conversation.sendMessage',
    { workspaceId: globex, id: 'message-foreign', chatId: 'chat-general', text: 'Hi' },
    'The change targets a workspace other than the current one',
  ],
])('refuses %s and writes nothing', async (_, name, args, message) => {
  const before = await countOf()
  expect(await resultOf(bobInAcme, name, { workspaceId: acme, ...args })).toEqual(failedWith(message))
  expect(await countOf()).toEqual(before)
})

test('a member prompts the agent at most 30 times a minute and posts at most 120 non-prompting messages a minute: the next one is refused with the rate-limit message and not written, a channel post still goes through after the prompts run out, another member still posts', async () => {
  const frozenAt = Date.now()
  const rateLimiter = createRateLimiter(rateBudgets, () => frozenAt)
  const limitedApp = createApp({ database, ...testAuthSettings, rateLimiter })
  const send = (member: typeof aliceInAcme, chatId: string, id: string) =>
    requestMutation(limitedApp, database, member, 'conversation.sendMessage', {
      workspaceId: acme,
      chatId,
      id,
      text: 'Hi',
    })
  const refusedFor = (seconds: number) => failedWith(`Too many requests: try again in ${seconds} seconds.`)
  for (let sent = 0; sent < rateBudgets.prompts.count; sent++)
    expect(await send(aliceInAcme, 'chat-invoice-bug', `message-prompt-${sent}`)).toEqual(succeeded)
  expect(await send(aliceInAcme, 'chat-invoice-bug', 'message-prompt-over')).toEqual(refusedFor(2))
  expect(await messageRow('message-prompt-over')).toBeUndefined()
  for (let posted = 0; posted < rateBudgets.messages.count; posted++)
    expect(await send(aliceInAcme, 'chat-welcome', `message-post-${posted}`)).toEqual(succeeded)
  expect(await send(aliceInAcme, 'chat-welcome', 'message-post-over')).toEqual(refusedFor(1))
  expect(await messageRow('message-post-over')).toBeUndefined()
  expect(await send(bobInAcme, 'chat-welcome', 'message-post-bob')).toEqual(succeeded)
})

test('once the members of a workspace together post more than its budget allows, the next message is refused in the workspace’s words and not written', async () => {
  const frozenAt = Date.now()
  const rateLimiter = createRateLimiter(
    { ...rateBudgets, workspaceRequests: { ...rateBudgets.workspaceRequests, count: 2 } },
    () => frozenAt,
  )
  const limitedApp = createApp({ database, ...testAuthSettings, rateLimiter })
  const post = (member: typeof aliceInAcme, id: string) =>
    requestMutation(limitedApp, database, member, 'conversation.sendMessage', {
      workspaceId: acme,
      chatId: 'chat-welcome',
      id,
      text: 'Hi',
    })
  expect(await post(aliceInAcme, 'message-shared-alice')).toEqual(succeeded)
  expect(await post(bobInAcme, 'message-shared-bob')).toEqual(succeeded)
  expect(await post(bobInAcme, 'message-shared-over')).toEqual(
    failedWith('Your workspace is sending too many requests: try again in 30 seconds.'),
  )
  expect(await messageRow('message-shared-over')).toBeUndefined()
})
