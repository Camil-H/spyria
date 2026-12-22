import { afterAll, expect, test } from 'bun:test'
import { and, eq, gte } from 'drizzle-orm'
import { createDatabase } from './client.ts'
import {
  chatParticipants,
  chatRoles,
  events,
  messages,
  readMarkers,
  runtimeOrigins,
  threadReadMarkers,
} from './tables.ts'
import { createTestDatabase, databaseDropTimeoutMilliseconds, databaseUrlOf } from './testing.ts'

const seededDatabase = await createTestDatabase()
const { database } = seededDatabase
const billedDatabase = createDatabase(databaseUrlOf(seededDatabase.name), 'stripe')
afterAll(async () => {
  await billedDatabase.$client.end({ timeout: 5 })
  await seededDatabase.drop()
}, databaseDropTimeoutMilliseconds)

const refusalOf = (query: PromiseLike<unknown>) =>
  Promise.resolve(query).then(
    () => 'accepted',
    (error) => error.cause ?? error,
  )

let nextSeq = 100

const message = (overrides: Partial<typeof messages.$inferInsert>) => ({
  workspaceId: 'workspace-globex',
  chatId: 'chat-general',
  id: `message-${crypto.randomUUID()}`,
  seq: nextSeq++,
  kind: 'member' as const,
  authorId: 'member-alice',
  body: 'Hello',
  createdAt: new Date(),
  ...overrides,
})

const event = (overrides: Partial<typeof events.$inferInsert>) => ({
  workspaceId: 'workspace-acme',
  chatId: 'chat-welcome',
  id: `event-${crypto.randomUUID()}`,
  seq: 100,
  type: 'message.posted',
  payload: {},
  createdAt: new Date(),
  ...overrides,
})

const crossTenantWrites = {
  'a message in a chat of another workspace': () =>
    database.insert(messages).values(message({ chatId: 'chat-welcome' })),
  'a message authored by a non-member of the workspace': () =>
    database.insert(messages).values(message({ authorId: 'member-bob' })),
  'a reply to a message of another workspace': () =>
    database.insert(messages).values(message({ replyToId: 'message-welcome-1' })),
  'a thread reply to a message of another workspace': () =>
    database.insert(messages).values(message({ threadRootId: 'message-welcome-1' })),
  'a reply quoting a message of another workspace': () =>
    database.insert(messages).values(message({ quotedMessageId: 'message-welcome-1' })),
  'a thread read marker on a message of another workspace': () =>
    database.insert(threadReadMarkers).values({
      workspaceId: 'workspace-globex',
      userId: 'member-alice',
      chatId: 'chat-general',
      threadRootId: 'message-welcome-1',
      lastReadSeq: 1,
    }),
  'a runtime origin whose runtime chat is in another workspace': () =>
    database.insert(runtimeOrigins).values({
      workspaceId: 'workspace-globex',
      chatId: 'chat-general',
      runtimeChatId: 'chat-research',
      messageId: 'message-general-1',
      startedBy: 'member-alice',
    }),
  'a runtime origin on a message of another workspace': () =>
    database.insert(runtimeOrigins).values({
      workspaceId: 'workspace-globex',
      chatId: 'chat-general',
      runtimeChatId: 'chat-general',
      messageId: 'message-welcome-1',
      startedBy: 'member-alice',
    }),
  'a participant filing a chat in a project of another workspace': () =>
    database
      .update(chatParticipants)
      .set({ projectId: 'project-launch' })
      .where(and(eq(chatParticipants.chatId, 'chat-welcome'), eq(chatParticipants.userId, 'member-alice'))),
  "a participant filing a chat in another member's project": () =>
    database
      .update(chatParticipants)
      .set({ projectId: 'project-support' })
      .where(and(eq(chatParticipants.chatId, 'chat-standup'), eq(chatParticipants.userId, 'member-alice'))),
  'a read marker on a chat of another workspace': () =>
    database
      .insert(readMarkers)
      .values({ workspaceId: 'workspace-globex', userId: 'member-alice', chatId: 'chat-welcome', lastReadSeq: 1 }),
  'a participant whose role is not in its workspace': () =>
    database
      .insert(chatParticipants)
      .values({ workspaceId: 'workspace-acme', chatId: 'chat-research', userId: 'member-bob', roleId: 'missing' }),
}

test('refuses a chat role without chat.read', async () => {
  expect(
    await refusalOf(
      database.insert(chatRoles).values({
        workspaceId: 'workspace-acme',
        id: 'poster',
        name: 'Poster',
        permissions: ['chat.post'],
        builtIn: false,
      }),
    ),
  ).toMatchObject({ code: '23514' })
})

test('a same-tenant message, thread reply and quoting reply are accepted', async () => {
  expect(await refusalOf(database.insert(messages).values(message({})))).toBe('accepted')
  expect(await refusalOf(database.insert(messages).values(message({ threadRootId: 'message-general-1' })))).toBe(
    'accepted',
  )
  expect(await refusalOf(database.insert(messages).values(message({ quotedMessageId: 'message-general-1' })))).toBe(
    'accepted',
  )
})

test.each(Object.entries(crossTenantWrites))('refuses %s', async (_, write) => {
  expect(await refusalOf(write())).toMatchObject({ code: '23503' })
})

test('refuses a duplicate (chat_id, seq) on messages and on events', async () => {
  expect(await refusalOf(database.insert(messages).values(message({ seq: 2 })))).toMatchObject({ code: '23505' })
  expect(await refusalOf(database.insert(events).values(event({ seq: 1 })))).toMatchObject({ code: '23505' })
})

test('rejects UPDATE and DELETE on events', async () => {
  const allEvents = () => database.select().from(events).orderBy(events.workspaceId, events.chatId, events.seq)
  const eventsBefore = await allEvents()
  expect(await refusalOf(database.update(events).set({ type: 'edited' }).where(eq(events.seq, 1)))).toMatchObject({
    code: 'P0001',
    message: 'events are append-only: UPDATE rejected',
  })
  expect(await refusalOf(database.delete(events).where(eq(events.seq, 1)))).toMatchObject({
    code: 'P0001',
    message: 'events are append-only: DELETE rejected',
  })
  expect(await allEvents()).toEqual(eventsBefore)
})

test('an event changes only to blank the body and drop the attachments of a deleted message, in a transaction that names that message', async () => {
  const blanked = { body: '', redacted: true }
  const attachments = [{ id: 'attachment-1', name: 'salaries.xlsx', type: 'application/octet-stream', size: 10 }]
  const posted = async (id: string, seq: number, deletedAt: Date | null) => {
    await database
      .insert(messages)
      .values(message({ workspaceId: 'workspace-acme', chatId: 'chat-welcome', id, seq, body: '', deletedAt }))
    await database.insert(events).values(event({ id, seq, payload: { kind: 'member', body: 'hunter2', attachments } }))
  }
  const redaction = (
    id: string,
    {
      naming = id,
      payload = blanked,
      dropped = 'attachments',
    }: { naming?: string; payload?: object; dropped?: string } = {},
  ) =>
    database.$client.begin(async (sql) => {
      await sql`select set_config('spyria.redacting_message', ${`workspace-acme/${naming}`}, true)`
      await sql`update events set payload = (payload - ${dropped}::text) || ${JSON.stringify(payload)}::jsonb
        where workspace_id = 'workspace-acme' and id = ${id}`
    })
  const payloadOf = async (id: string) => (await database.select().from(events).where(eq(events.id, id)))[0]?.payload
  await posted('message-live', 200, null)
  await posted('message-deleted', 201, new Date())
  const updateRejected = { message: 'events are append-only: UPDATE rejected' }

  expect(await refusalOf(redaction('message-live'))).toMatchObject(updateRejected)
  expect(await refusalOf(redaction('message-deleted', { naming: 'message-live' }))).toMatchObject(updateRejected)
  expect(await refusalOf(redaction('message-deleted', { payload: { body: 'forged' } }))).toMatchObject(updateRejected)
  expect(await refusalOf(redaction('message-deleted', { dropped: 'nothing' }))).toMatchObject(updateRejected)
  expect(await payloadOf('message-deleted')).toEqual({ kind: 'member', body: 'hunter2', attachments })

  expect(await refusalOf(redaction('message-deleted'))).toBe('accepted')
  expect(await payloadOf('message-deleted')).toEqual({ kind: 'member', ...blanked })
  expect(await payloadOf('message-live')).toEqual({ kind: 'member', body: 'hunter2', attachments })
})

test('an event is deleted as expired history only when its message was posted before its workspace’s period plus 7 days, its plan counting only with billing on, at least 7 days after the period got shorter, never when it records session state, and in a transaction naming that workspace', async () => {
  await billedDatabase.$client`
    insert into workspace_plans (workspace_id, plan, changed_at) values
      ('workspace-acme', 'starter', now()), ('workspace-globex', 'starter', now())`
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3_600_000)
  const posted = async (workspaceId: string, chatId: string, id: string, seq: number, days: number) => {
    await database.insert(messages).values(message({ workspaceId, chatId, id, seq, createdAt: daysAgo(days) }))
    await database
      .insert(events)
      .values(
        event({ workspaceId, chatId, id, seq, payload: { kind: 'member', body: 'Hello' }, createdAt: daysAgo(days) }),
      )
  }
  await posted('workspace-acme', 'chat-welcome', 'message-expired', 300, 98)
  await posted('workspace-acme', 'chat-welcome', 'message-hidden', 301, 95)
  await posted('workspace-globex', 'chat-general', 'message-globex-expired', 302, 98)
  await database.insert(events).values(
    event({
      id: 'event-recent-edit',
      seq: 303,
      type: 'message.edited',
      payload: { messageId: 'message-expired', body: 'Edited' },
      createdAt: daysAgo(2),
    }),
  )
  await database
    .insert(events)
    .values(event({ id: 'event-old-rename', seq: 304, type: 'chat.renamed', payload: {}, createdAt: daysAgo(200) }))
  await database.insert(events).values(
    event({
      id: 'event-old-session',
      seq: 305,
      type: 'agent.event',
      payload: { event: { update: { sessionUpdate: 'session_started', sessionId: 'session-old' } } },
      createdAt: daysAgo(200),
    }),
  )
  const endHistoryGrace = () =>
    database.$client`update workspaces set history_grace_ends_at = now() - interval '1 second'
      where workspace_id in ('workspace-acme', 'workspace-globex')`
  const expiringOn = (connection: typeof database) => (naming: string | null, id: string) =>
    connection.$client.begin(async (sql) => {
      if (naming) await sql`select set_config('spyria.expiring_history', ${naming}, true)`
      await sql`delete from events where id = ${id}`
    })
  const expiring = expiringOn(billedDatabase)
  const expiringWithBillingOff = expiringOn(database)
  const eventIds = async () =>
    (await database.select({ id: events.id }).from(events).where(gte(events.seq, 300))).map(({ id }) => id).toSorted()
  const deleteRejected = { code: 'P0001', message: 'events are append-only: DELETE rejected' }

  expect(await refusalOf(expiring('workspace-acme', 'message-hidden'))).toMatchObject(deleteRejected)
  expect(await refusalOf(expiring(null, 'message-expired'))).toMatchObject(deleteRejected)
  expect(await refusalOf(expiring('workspace-acme', 'message-globex-expired'))).toMatchObject(deleteRejected)
  expect(await refusalOf(expiring('workspace-acme', 'event-old-rename'))).toMatchObject(deleteRejected)
  expect(await refusalOf(expiring('workspace-acme', 'message-expired'))).toMatchObject(deleteRejected)
  await endHistoryGrace()
  expect(await refusalOf(expiringWithBillingOff('workspace-acme', 'message-expired'))).toMatchObject(deleteRejected)
  expect(await refusalOf(expiring('workspace-acme', 'event-old-session'))).toMatchObject(deleteRejected)
  await billedDatabase.$client`update workspace_plans set plan = 'team' where workspace_id = 'workspace-acme'`
  expect(await refusalOf(expiring('workspace-acme', 'message-expired'))).toMatchObject(deleteRejected)
  await billedDatabase.$client`update workspace_plans set plan = 'starter' where workspace_id = 'workspace-acme'`
  expect(await refusalOf(expiring('workspace-acme', 'message-expired'))).toMatchObject(deleteRejected)
  await endHistoryGrace()
  await database.$client`update workspaces set suspended_at = now() where workspace_id = 'workspace-acme'`
  expect(await refusalOf(expiring('workspace-acme', 'message-expired'))).toMatchObject(deleteRejected)
  await database.$client`update workspaces set suspended_at = null where workspace_id = 'workspace-acme'`
  expect(await eventIds()).toEqual([
    'event-old-rename',
    'event-old-session',
    'event-recent-edit',
    'message-expired',
    'message-globex-expired',
    'message-hidden',
  ])

  expect(await refusalOf(expiring('workspace-acme', 'event-recent-edit'))).toBe('accepted')
  expect(await refusalOf(expiring('workspace-acme', 'message-expired'))).toBe('accepted')
  expect(await eventIds()).toEqual([
    'event-old-rename',
    'event-old-session',
    'message-globex-expired',
    'message-hidden',
  ])
})
