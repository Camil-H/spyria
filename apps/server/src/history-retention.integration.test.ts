import { afterAll, afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { historyJobs, rebuildMessages } from '@spyria/conversation/server'
import { createDatabase, type Database } from '@spyria/db/postgres'
import { databaseUrlOf } from '@spyria/db/testing'
import { schema } from '@spyria/db/zero'
import { createZeroStore } from '@spyria/db/zero-store'
import { historyJobType, type MemberId, workspaceId } from '@spyria/kernel'
import { createApp } from './app.ts'
import { createdHostSettingsFor, createFakeMachineCloud } from './testing/fake-machine-cloud.ts'
import {
  acme,
  alice,
  aliceInAcme,
  asMember,
  bob,
  createFakeHosts,
  failedWith,
  llmGatewayAt,
  mcpCall,
  newChat,
  openSharedTestApp,
  openZeroStore,
  rpcOf,
  runtimeTurn,
  sessionTokenOf,
  succeeded,
  testAuthSettings,
  textOf,
  waitFor,
  waitingOnLock,
  workspaceEventsOf,
} from './testing/testing.ts'

setDefaultTimeout(30_000)
const { database, port, resultOf } = await openSharedTestApp()
const sql = database.$client
const { fakeHost, disconnectFakeHosts } = createFakeHosts({ port, database })
const [databaseRow] = await sql<{ name: string }[]>`select current_database() as name`
const billedDatabase = createDatabase(databaseUrlOf(databaseRow?.name ?? ''), 'stripe')
const billedApp = createApp({
  database: billedDatabase,
  ...testAuthSettings,
  billing: 'stripe',
  llmGateway: llmGatewayAt('http://127.0.0.1:9'),
  createdHosts: createdHostSettingsFor(createFakeMachineCloud().machineCloud),
})
const markBatchSize = 1000
const markHiddenHistory = async (on: Database = database) => {
  let marked = markBatchSize
  while (marked === markBatchSize)
    marked =
      (await on.$client<{ marked: number }[]>`select mark_history_hidden(${acme}, ${markBatchSize}) as marked`)[0]
        ?.marked ?? 0
}
afterEach(async () => {
  await disconnectFakeHosts()
  await sql`delete from workspace_plans where workspace_id = ${acme}`
  await sql`update workspaces set suspended_at = null, history_days = null, history_grace_days = null, history_grace_ends_at = null
    where workspace_id = ${acme}`
  await markHiddenHistory()
})
afterAll(async () => {
  await disconnectFakeHosts()
  await billedDatabase.$client.end({ timeout: 5 })
})

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3_600_000).toISOString()
const seqByChat = new Map<string, number>()
const nextSeqOf = (chatId: string) => {
  const seq = (seqByChat.get(chatId) ?? 0) + 1
  seqByChat.set(chatId, seq)
  return seq
}
const changePlan = (plan: 'starter' | 'team' | 'enterprise') =>
  billedDatabase.$client`insert into workspace_plans (workspace_id, plan, changed_at) values (${acme}, ${plan}, now())
      on conflict (workspace_id) do update set plan = excluded.plan`
const endHistoryGrace = () =>
  sql`update workspaces set history_grace_ends_at = now() - interval '1 second' where workspace_id = ${acme}`
const keepFor = async (days: 90 | null) => {
  await sql`update workspaces set history_days = ${days} where workspace_id = ${acme}`
  await endHistoryGrace()
  await markHiddenHistory()
}
const posted = async (
  chatId: string,
  id: string,
  ageDays: number,
  { body = id, threadRootId = null }: { body?: string; threadRootId?: string | null } = {},
) => {
  const seq = nextSeqOf(chatId)
  const createdAt = daysAgo(ageDays)
  const payload = { kind: 'member', body, replyToId: null, ...(threadRootId && { threadRootId }) }
  await sql.begin(async (tx) => {
    await tx`
      insert into events (workspace_id, chat_id, id, seq, type, actor, actor_kind, payload, created_at)
      values (${acme}, ${chatId}, ${id}, ${seq}, 'message.posted', ${alice}, 'member', ${JSON.stringify(payload)}::jsonb,
        ${createdAt}::timestamptz)`
    await tx`
      insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, thread_root_id, created_at)
      values (${acme}, ${chatId}, ${id}, ${seq}, 'member', ${alice}, ${body}, ${threadRootId}, ${createdAt}::timestamptz)`
  })
  return id
}
const chatEvent = (chatId: string, type: string, ageDays: number, payload: object) =>
  sql`
    insert into events (workspace_id, chat_id, id, seq, type, payload, created_at)
    values (${acme}, ${chatId}, ${`event-${crypto.randomUUID()}`}, ${nextSeqOf(chatId)}, ${type},
      ${JSON.stringify(payload)}::jsonb, ${daysAgo(ageDays)}::timestamptz)`
const agentUpdate = (update: object) => ({
  replyToId: null,
  event: { id: `conversation-${crypto.randomUUID()}:1`, kind: 'ACPUpdate', timestamp: '', update },
})
const historyJobRunOn = async (on: Database) => {
  await sql`update jobs set state = 'done', finished_at = now()
    where workspace_id = ${acme} and type = ${historyJobType} and state = 'queued'`
  return zeroDrizzle(schema, on).transaction((tx) =>
    historyJobs[historyJobType]({ workspaceId: workspaceId(acme), transact: (work) => work(tx) }),
  )
}
const seeBilling = (billing: 'off' | 'stripe') =>
  sql`update workspaces set history_billing = ${billing} where workspace_id = ${acme}`
const runHistoryJob = async (on: Database = database) => {
  await seeBilling(on === billedDatabase ? 'stripe' : 'off')
  return historyJobRunOn(on)
}
const workspaceEventsOfType = async (type: string) =>
  (await workspaceEventsOf(database)).filter((event) => event.type === type)
const idsOf = (rows: readonly unknown[]) => rows.map((row) => (row as { id: string }).id).toSorted()
const messagesOfChat = (chatId: string) =>
  database.query.messages.findMany({ where: { chatId }, orderBy: { seq: 'asc' } })
const syncedRows = async (
  viewerId: MemberId | string,
  name: 'chatMessages' | 'searchMessages',
  args: Record<string, string | number>,
) => {
  const store = await openZeroStore(createZeroStore, viewerId, [acme])
  store.watch(workspaceId(acme), name, args)
  await waitFor(() => store.scopedStatus(workspaceId(acme), name, args)?.isComplete === true)
  return store.scopedStatus(workspaceId(acme), name, args)?.rows ?? []
}
const rootsSeenBy = async (viewerId: string, chatId: string) =>
  (await syncedRows(viewerId, 'chatMessages', { chatId, limit: 50, since: 0 })).map((row) => {
    const { id, threadReplies } = row as { id: string; threadReplies: readonly { id: string }[] }
    return { id, threadReplies: idsOf(threadReplies) }
  })

test('with a 90-day period, a message older than it reaches no member, search or agent tool, its newer reply comes without it, to members, agents and the chat list alike, and a period without limit shows it again', async () => {
  const word = `wombat${crypto.randomUUID().slice(0, 8)}`
  const channel = await newChat({ type: 'channel' })
  const old = await posted(channel, `message-${crypto.randomUUID()}`, 100, { body: `The ${word} launch` })
  const recent = await posted(channel, `message-${crypto.randomUUID()}`, 10, { body: `The ${word} recap` })
  const reply = await posted(channel, `message-${crypto.randomUUID()}`, 3, { threadRootId: old })
  await keepFor(90)

  expect((await rootsSeenBy(bob, channel)).toSorted((first, second) => first.id.localeCompare(second.id))).toEqual(
    [
      { id: recent, threadReplies: [] },
      { id: reply, threadReplies: [] },
    ].toSorted((first, second) => first.id.localeCompare(second.id)),
  )
  expect(idsOf(await syncedRows(bob, 'searchMessages', { text: word }))).toEqual([recent])
  const host = await fakeHost('History host')
  const { token } = await runtimeTurn(host, bob)
  const call = async (name: string, input: object) =>
    textOf(
      (await mcpCall(host, token, rpcOf('tools/call', { name, arguments: input }), {}, undefined, '/mcp/spyria'))
        .result,
    )
  const searched = await call('search_public_chats', { query: word })
  expect(searched).toContain('recap')
  expect(searched).not.toContain('launch')
  const read = await call('read_public_chat', { chatId: channel })
  expect(read).toContain('recap')
  expect(read).not.toContain('launch')
  expect(read).toContain(`[${reply}]`)
  const store = await openZeroStore(createZeroStore, bob, [acme])
  const chatListLatest = () => idsOf(store.read().latestMessages.filter((message) => message.chatId === channel))
  await waitFor(() => Bun.deepEquals(chatListLatest(), [reply]))

  await keepFor(null)
  expect(await rootsSeenBy(bob, channel)).toEqual([
    { id: recent, threadReplies: [] },
    { id: old, threadReplies: [reply] },
  ])
  expect(await call('read_public_chat', { chatId: channel })).toContain('launch')
})

test('a period change requests a history run at once, and a member who stays connected stops syncing a message it hides, in search, the chat list and the chat window, sees the chat flagged, and syncs it again once the period is without limit', async () => {
  await keepFor(null)
  const channel = await newChat({ type: 'channel' })
  const old = await posted(channel, `message-${crypto.randomUUID()}`, 120)
  const search = { text: old }
  const chatWindow = { chatId: channel, limit: 50, since: 0 }
  const watchedBy = async () => {
    const store = await openZeroStore(createZeroStore, bob, [acme])
    store.watch(workspaceId(acme), 'searchMessages', search)
    store.watch(workspaceId(acme), 'chatMessages', chatWindow)
    return () => ({
      search: idsOf(store.scopedStatus(workspaceId(acme), 'searchMessages', search)?.rows ?? []),
      chatList: idsOf(store.read().latestMessages.filter((message) => message.chatId === channel)),
      chatWindow: idsOf(store.scopedStatus(workspaceId(acme), 'chatMessages', chatWindow)?.rows ?? []),
      hasHiddenHistory: store.read().chats.find((chat) => chat.id === channel)?.hasHiddenHistory,
    })
  }
  const seen = { search: [old], chatList: [old], chatWindow: [old], hasHiddenHistory: false }
  const hidden = { search: [], chatList: [], chatWindow: [], hasHiddenHistory: true }
  const connectedWithoutLimit = await watchedBy()
  await waitFor(() => Bun.deepEquals(connectedWithoutLimit(), seen))
  const queuedRunAt = async () =>
    (
      await sql<{ runAt: Date }[]>`select run_at as "runAt" from jobs
        where workspace_id = ${acme} and type = ${historyJobType} and state = 'queued'`
    ).map((job) => new Date(job.runAt).getTime())

  await keepFor(90)
  expect((await queuedRunAt()).every((runAt) => runAt <= Date.now())).toBe(true)
  expect(await queuedRunAt()).toHaveLength(1)
  await waitFor(() => Bun.deepEquals(connectedWithoutLimit(), hidden))

  const connectedOnNinetyDays = await watchedBy()
  await waitFor(() => Bun.deepEquals(connectedOnNinetyDays(), hidden))
  await keepFor(null)
  await waitFor(() => Bun.deepEquals(connectedOnNinetyDays(), seen))
  await waitFor(() => Bun.deepEquals(connectedWithoutLimit(), seen))
})

test('with a 90-day period, a member can neither edit nor delete a message older than it, and nothing is written', async () => {
  const channel = await newChat({ type: 'channel' })
  const old = await posted(channel, `message-${crypto.randomUUID()}`, 100)
  await keepFor(90)
  const eventCount = async () =>
    (await sql`select count(*)::int as count from events where chat_id = ${channel}`)[0]?.count
  const before = await eventCount()

  expect(
    await resultOf(aliceInAcme, 'conversation.editMessage', { workspaceId: acme, messageId: old, text: 'Rewritten' }),
  ).toEqual(failedWith(`Message ${old} was not found`))
  expect(await resultOf(aliceInAcme, 'conversation.deleteMessage', { workspaceId: acme, messageId: old })).toEqual(
    failedWith(`Message ${old} was not found`),
  )
  expect(await eventCount()).toBe(before)
  expect([...(await sql`select body from messages where id = ${old}`)]).toEqual([{ body: old }])
})

test('the daily job deletes, after 97 days, a message with its later edit, its attachments and its rows, keeps newer history and the session, keeps the audit log’s text of its deletion, records the run, a rebuild gives the same messages, and the reply stays in the chat once the period is without limit', async () => {
  await keepFor(90)
  await runHistoryJob()
  const channel = await newChat({ type: 'channel' })
  const expired = await posted(channel, `message-${crypto.randomUUID()}`, 98)
  await chatEvent(channel, 'message.edited', 1, { messageId: expired, body: 'Edited yesterday' })
  await sql`
    insert into deleted_message_texts (workspace_id, chat_id, message_id, body, deleted_by, deleted_at)
    values (${acme}, ${channel}, ${expired}, 'The text the audit log keeps', ${alice}, ${daysAgo(50)}::timestamptz)`
  await sql`
    insert into message_attachments (workspace_id, chat_id, id, uploader_id, message_id, name, media_type, size, content, created_at)
    values (${acme}, ${channel}, 'attachment-expired', ${alice}, ${expired}, 'plan.pdf', 'application/pdf', 1, '\\x00',
      ${daysAgo(98)}::timestamptz)`
  const hidden = await posted(channel, `message-${crypto.randomUUID()}`, 96)
  const reply = await posted(channel, `message-${crypto.randomUUID()}`, 2, { threadRootId: expired })
  await chatEvent(channel, 'agent.event', 99, agentUpdate({ sessionUpdate: 'session_started', sessionId: 'session-1' }))
  await chatEvent(channel, 'agent.event', 99, agentUpdate({ sessionUpdate: 'agent_message_chunk' }))
  await chatEvent(channel, 'chat.renamed', 99, { name: 'Renamed' })
  await keepFor(90)

  await runHistoryJob()

  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([hidden, reply])
  expect([
    ...(await sql`
      select type, coalesce(payload->'event'->'update'->>'sessionUpdate', '') as "update" from events
      where workspace_id = ${acme} and chat_id = ${channel} order by seq`),
  ]).toEqual([
    { type: 'message.posted', update: '' },
    { type: 'message.posted', update: '' },
    { type: 'agent.event', update: 'session_started' },
    { type: 'chat.renamed', update: '' },
  ])
  expect([...(await sql`select id from message_attachments where id = 'attachment-expired'`)]).toEqual([])
  expect([...(await sql`select body from deleted_message_texts where message_id = ${expired}`)]).toEqual([
    { body: 'The text the audit log keeps' },
  ])
  const run = (await workspaceEventsOfType('history.expired')).at(-1)
  expect({ type: run?.type, actorId: run?.actorId, messages: run?.payload.messages }).toEqual({
    type: 'history.expired',
    actorId: 'history.retention',
    messages: 1,
  })
  expect(run?.payload.attachments).toBe(1)
  expect([
    ...(await sql`select run_at = date_bin('1 day', now(), timestamptz 'epoch') + interval '1 day 1 minute'
        as "isJustAfterMidnight" from jobs
      where workspace_id = ${acme} and type = ${historyJobType} and state = 'queued'`),
  ]).toEqual([{ isJustAfterMidnight: true }])

  const projected = await messagesOfChat(channel)
  await zeroDrizzle(schema, database).transaction((tx) => rebuildMessages(tx, { workspaceId: acme, chatId: channel }))
  expect(await messagesOfChat(channel)).toEqual(projected)

  expect(await rootsSeenBy(bob, channel)).toEqual([{ id: reply, threadReplies: [] }])
  await keepFor(null)
  expect(await rootsSeenBy(bob, channel)).toEqual([
    { id: reply, threadReplies: [] },
    { id: hidden, threadReplies: [] },
  ])
})

test('with a 90-day period, a pull request card is dated by its last change: one changed 3 days ago stays, is copied into a fork and survives the daily job, while one untouched for 100 days is left out of a fork', async () => {
  const chat = await newChat()
  await sql`update chats set mode = 'dev', repository = 'acme/app', base_branch = 'main', git_branch = 'spyria/old' where id = ${chat}`
  const card = `message-${crypto.randomUUID()}`
  const step = {
    type: 'pull_request',
    repository: 'acme/app',
    number: 7,
    url: 'https://github.test/acme/app/pull/7',
    title: 'Old work',
    state: 'open',
    headSha: 'abc',
    commits: 1,
    checks: {},
    review: null,
    comments: [],
  }
  await chatEvent(chat, 'message.posted', 100, { kind: 'step', body: 'pull_request', replyToId: null, step })
  await sql`
    insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, step, created_at)
    values (${acme}, ${chat}, ${card}, ${nextSeqOf(chat)}, 'step', ${alice}, 'pull_request', ${JSON.stringify(step)}::jsonb,
      ${daysAgo(100)}::timestamptz)`
  await keepFor(90)
  const cardsInFork = async () => {
    const forked = `chat-${crypto.randomUUID()}`
    expect(
      await resultOf(aliceInAcme, 'conversation.forkChat', {
        workspaceId: acme,
        id: `message-${crypto.randomUUID()}`,
        chatId: forked,
        sourceChatId: chat,
        workingBranch: 'spyria/old',
      }),
    ).toEqual(succeeded)
    return (await messagesOfChat(forked)).filter((message) => message.body === 'pull_request').length
  }

  expect(await cardsInFork()).toBe(0)
  await chatEvent(chat, 'message.step_changed', 3, { messageId: card, step: { ...step, commits: 2 } })
  await sql`update messages set step = ${JSON.stringify({ ...step, commits: 2 })}::jsonb where id = ${card}`
  expect(await cardsInFork()).toBe(1)
  await runHistoryJob()
  expect((await messagesOfChat(chat)).map((message) => message.id)).toEqual([card])
})

test('the daily job deletes a pull request card untouched for 100 days, and the audit log keeps the entries for that pull request unchanged', async () => {
  const chat = await newChat()
  const card = `message-${crypto.randomUUID()}`
  const number = Math.floor(Math.random() * 1_000_000)
  const step = (state: string) => ({
    type: 'pull_request',
    repository: 'acme/history',
    number,
    url: `https://github.test/acme/history/pull/${number}`,
    title: 'Old totals',
    state,
    headSha: 'abc',
    commits: 1,
    checks: {},
    review: null,
    comments: [],
  })
  const recorded = (id: string, type: string, ageDays: number, payload: object) =>
    sql`
      insert into events (workspace_id, chat_id, id, seq, type, actor, actor_kind, payload, created_at)
      values (${acme}, ${chat}, ${id}, ${nextSeqOf(chat)}, ${type}, ${alice}, 'member', ${JSON.stringify(payload)}::jsonb,
        ${daysAgo(ageDays)}::timestamptz)`
  await recorded(card, 'message.posted', 110, {
    kind: 'step',
    body: 'pull_request',
    replyToId: null,
    step: step('open'),
  })
  await recorded(`event-${crypto.randomUUID()}`, 'message.step_changed', 100, { messageId: card, step: step('merged') })
  await sql`
    insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, step, created_at)
    values (${acme}, ${chat}, ${card}, ${nextSeqOf(chat)}, 'step', ${alice}, 'pull_request',
      ${JSON.stringify(step('merged'))}::jsonb, ${daysAgo(110)}::timestamptz)`
  await keepFor(90)
  const pullRequestEntries = async () =>
    JSON.parse((await asMember(alice, 'GET', '/api/audit-log?group=Publishing')).body)
      .entries.filter(({ target }: { target: string }) => target === `acme/history#${number}`)
      .map(({ key, ...entry }: { key: string }) => entry)
  const before = await pullRequestEntries()
  expect(before.map(({ action }: { action: string }) => action)).toEqual([
    'Merged a pull request',
    'Opened a pull request',
  ])

  await runHistoryJob()

  expect(await messagesOfChat(chat)).toEqual([])
  expect(await pullRequestEntries()).toEqual(before)
})

test('a pull request card changed while the daily job waits for its chat stays, and the rest of the batch is deleted', async () => {
  const chat = await newChat()
  const expired = await posted(chat, `message-${crypto.randomUUID()}`, 100)
  const card = `message-${crypto.randomUUID()}`
  const step = (state: string) => ({
    type: 'pull_request',
    repository: 'acme/history',
    number: 7,
    url: 'https://github.test/acme/history/pull/7',
    title: 'Totals',
    state,
    headSha: 'abc',
    commits: 1,
    checks: {},
    review: null,
    comments: [],
  })
  await sql`
    insert into events (workspace_id, chat_id, id, seq, type, actor, actor_kind, payload, created_at)
    values (${acme}, ${chat}, ${card}, ${nextSeqOf(chat)}, 'message.posted', ${alice}, 'member',
      ${JSON.stringify({ kind: 'step', body: 'pull_request', replyToId: null, step: step('open') })}::jsonb,
      ${daysAgo(110)}::timestamptz)`
  await sql`
    insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, step, created_at)
    values (${acme}, ${chat}, ${card}, ${nextSeqOf(chat)}, 'step', ${alice}, 'pull_request',
      ${JSON.stringify(step('open'))}::jsonb, ${daysAgo(110)}::timestamptz)`
  await keepFor(90)

  let job: Promise<unknown> | undefined
  await sql.begin(async (holder) => {
    await holder`select 1 from chats where workspace_id = ${acme} and id = ${chat} for update`
    let isJobSettled = false
    job = runHistoryJob().finally(() => {
      isJobSettled = true
    })
    await waitFor(async () => isJobSettled || (await waitingOnLock(database)))
    await holder`
      insert into events (workspace_id, chat_id, id, seq, type, payload, created_at)
      values (${acme}, ${chat}, ${`event-${crypto.randomUUID()}`}, ${nextSeqOf(chat)}, 'message.step_changed',
        ${JSON.stringify({ messageId: card, step: step('merged') })}::jsonb, now())`
    await holder`
      update messages set step = ${JSON.stringify(step('merged'))}::jsonb
      where workspace_id = ${acme} and id = ${card}`
  })
  await job

  expect((await messagesOfChat(chat)).map((message) => message.id)).toEqual([card])
  expect(
    (await sql`select id from events where workspace_id = ${acme} and chat_id = ${chat} and id = ${expired}`).length,
  ).toBe(0)
  expect(
    (await sql`select type from events where workspace_id = ${acme} and chat_id = ${chat} order by seq`).map(
      ({ type }) => type,
    ),
  ).toEqual(['message.posted', 'message.step_changed'])
})

test('marking hidden history waits for a writer holding the chat before taking any of its messages, so a change to an old message while a run marks it lands without a deadlock', async () => {
  const channel = await newChat({ type: 'channel' })
  const old = await posted(channel, `message-${crypto.randomUUID()}`, 120)
  await sql`update workspaces set history_days = 90 where workspace_id = ${acme}`

  let marking: Promise<unknown> | undefined
  await sql.begin(async (holder) => {
    await holder`select 1 from chats where workspace_id = ${acme} and id = ${channel} for update`
    let isMarkingSettled = false
    marking = markHiddenHistory().finally(() => {
      isMarkingSettled = true
    })
    await waitFor(async () => isMarkingSettled || (await waitingOnLock(database)))
    expect(isMarkingSettled).toBe(false)
    await holder`update messages set body = 'Changed while the run waits' where workspace_id = ${acme} and id = ${old}`
  })
  await marking

  expect([...(await sql`select body, hidden from messages where workspace_id = ${acme} and id = ${old}`)]).toEqual([
    { body: 'Changed while the run waits', hidden: true },
  ])
  expect([
    ...(await sql`select has_hidden_history as "hasHiddenHistory" from chats where workspace_id = ${acme} and id = ${channel}`),
  ]).toEqual([{ hasHiddenHistory: true }])
})

test('after the daily job deletes a chat’s newest events, a new message is numbered after them, so members who had read them see it as unread', async () => {
  const chat = await newChat()
  await chatEvent(chat, 'member.joined', 200, { memberId: alice })
  await posted(chat, `message-${crypto.randomUUID()}`, 120)
  const newest = await posted(chat, `message-${crypto.randomUUID()}`, 110)
  const readUpTo =
    (await messagesOfChat(chat)).find((message) => message.id === newest)?.seq ?? Number.POSITIVE_INFINITY
  await keepFor(90)

  await runHistoryJob()
  expect(await messagesOfChat(chat)).toEqual([])

  const fresh = `message-${crypto.randomUUID()}`
  await resultOf(aliceInAcme, 'conversation.sendMessage', {
    workspaceId: acme,
    id: fresh,
    chatId: chat,
    text: 'Back again',
  })
  const [message] = await messagesOfChat(chat)
  expect(message?.id).toBe(fresh)
  expect(message?.seq).toBeGreaterThan(readUpTo)
})

test('after a fall from Team to Starter, or an Admin choosing a shorter period, the daily job deletes nothing newly hidden for 7 days, and a longer period within them brings it all back', async () => {
  const channel = await newChat({ type: 'channel' })
  const old = await posted(channel, `message-${crypto.randomUUID()}`, 400)
  const recent = await posted(channel, `message-${crypto.randomUUID()}`, 100)
  await changePlan('team')
  await endHistoryGrace()
  await changePlan('starter')

  await runHistoryJob(billedDatabase)
  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([old, recent])
  expect(await rootsSeenBy(bob, channel)).toEqual([])
  await changePlan('team')
  await runHistoryJob(billedDatabase)
  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([old, recent])
  expect(await rootsSeenBy(bob, channel)).toEqual([
    { id: recent, threadReplies: [] },
    { id: old, threadReplies: [] },
  ])

  await sql`delete from workspace_plans where workspace_id = ${acme}`
  expect((await asMember(alice, 'POST', '/api/history', { periodDays: 365 })).status).toBe(200)
  await endHistoryGrace()
  expect((await asMember(alice, 'POST', '/api/history', { periodDays: 30 })).status).toBe(200)
  await runHistoryJob()
  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([recent])

  await endHistoryGrace()
  await runHistoryJob()
  expect(await messagesOfChat(channel)).toEqual([])
})

test('the daily job keeps an expired new-session notice and its session_started event, so the chat resumes its latest session', async () => {
  const chat = await newChat()
  const sessionEvent = (id: string, sessionId: string, ageDays: number, resumeFailed: boolean) =>
    sql`
      insert into events (workspace_id, chat_id, id, seq, type, payload, created_at)
      values (${acme}, ${chat}, ${id}, ${nextSeqOf(chat)}, 'agent.event',
        ${JSON.stringify(agentUpdate({ sessionUpdate: 'session_started', sessionId, ...(resumeFailed && { resumeFailed }) }))}::jsonb,
        ${daysAgo(ageDays)}::timestamptz)`
  await sessionEvent(`event-${crypto.randomUUID()}`, 'session-older', 120, false)
  const notice = `event-${crypto.randomUUID()}`
  await sessionEvent(notice, 'session-latest', 110, true)
  await sql`
    insert into messages (workspace_id, chat_id, id, seq, kind, author_id, body, created_at)
    values (${acme}, ${chat}, ${notice}, ${nextSeqOf(chat)}, 'notice', null, 'Starting a new session',
      ${daysAgo(110)}::timestamptz)`
  const expired = await posted(chat, `message-${crypto.randomUUID()}`, 105)
  await keepFor(90)

  await runHistoryJob()

  expect((await messagesOfChat(chat)).map((message) => message.id)).toEqual([notice])
  expect(
    [
      ...(await sql`
        select payload->'event'->'update'->>'sessionId' as "sessionId" from events
        where workspace_id = ${acme} and chat_id = ${chat} order by seq`),
    ].map(({ sessionId }) => sessionId),
  ).toEqual(['session-older', 'session-latest'])
  expect((await sql`select 1 from events where workspace_id = ${acme} and id = ${expired}`).length).toBe(0)
})

test('with billing off, a plan set for the workspace changes nothing: a message older than 97 days reaches members and stays through the daily job, the browser keeps to the chosen period, and once billing is on the job hides it, keeps it 7 days and then deletes it', async () => {
  const channel = await newChat({ type: 'channel' })
  const old = await posted(channel, `message-${crypto.randomUUID()}`, 120)
  await changePlan('starter')
  await endHistoryGrace()

  await runHistoryJob()
  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([old])
  expect(await rootsSeenBy(bob, channel)).toEqual([{ id: old, threadReplies: [] }])

  const store = await openZeroStore(createZeroStore, bob, [acme])
  const browserPeriodDays = () =>
    store.read().workspaces.find((workspace) => workspace.id === workspaceId(acme))?.historyPeriodDays
  await sql`update workspaces set history_days = 365 where workspace_id = ${acme}`
  await waitFor(() => browserPeriodDays() === 365)
  await keepFor(null)
  await waitFor(() => browserPeriodDays() === null)

  await historyJobRunOn(billedDatabase)
  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([old])
  expect(await rootsSeenBy(bob, channel)).toEqual([])
  await endHistoryGrace()
  await historyJobRunOn(billedDatabase)
  expect(await messagesOfChat(channel)).toEqual([])
})

test('turning billing on keeps for 7 days the history a plan now shortens, then the daily job deletes it, and turning it off starts no grace', async () => {
  const channel = await newChat({ type: 'channel' })
  const old = await posted(channel, `message-${crypto.randomUUID()}`, 120)
  await keepFor(null)
  await changePlan('starter')
  await endHistoryGrace()
  await seeBilling('off')
  const historyOfAcme = async () =>
    (
      await sql<{ billing: string; isInGrace: boolean }[]>`
        select history_billing as billing, history_grace_ends_at > now() as "isInGrace"
        from workspaces where workspace_id = ${acme}`
    )[0]

  await historyJobRunOn(billedDatabase)
  expect(await historyOfAcme()).toEqual({ billing: 'stripe', isInGrace: true })
  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([old])

  await endHistoryGrace()
  await historyJobRunOn(billedDatabase)
  expect(await messagesOfChat(channel)).toEqual([])

  await historyJobRunOn(database)
  expect(await historyOfAcme()).toEqual({ billing: 'off', isInGrace: false })
})

test('a suspended workspace keeps its expired history, and the job deletes it once the workspace is turned back on', async () => {
  const channel = await newChat({ type: 'channel' })
  const expired = await posted(channel, `message-${crypto.randomUUID()}`, 120)
  await keepFor(90)
  await sql`update workspaces set suspended_at = now() where workspace_id = ${acme}`
  const runsBefore = (await workspaceEventsOfType('history.expired')).length

  await runHistoryJob()
  expect((await messagesOfChat(channel)).map((message) => message.id)).toEqual([expired])
  expect(await workspaceEventsOfType('history.expired')).toHaveLength(runsBefore)

  await sql`update workspaces set suspended_at = null where workspace_id = ${acme}`
  await runHistoryJob()
  expect(await messagesOfChat(channel)).toEqual([])
  expect(await workspaceEventsOfType('history.expired')).toHaveLength(runsBefore + 1)
})

test('only an Admin chooses the history period: on every workspace with billing off, even one a plan was set for, and with billing on only on Enterprise or without a plan; a change is audited', async () => {
  const historyOf = async (userId: string, body?: object) => {
    const response = await asMember(userId, body ? 'POST' : 'GET', '/api/history', body)
    return { status: response.status, body: JSON.parse(response.body) }
  }
  const billedHistoryOf = async (userId: string, body?: object) => {
    const response = await billedApp.request('/api/history', {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${await sessionTokenOf(database, acme, userId)}`,
        'content-type': 'application/json',
      },
      ...(body && { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }
  const periodChangesBefore = (await workspaceEventsOfType('history.period_changed')).length
  expect(await historyOf(bob)).toEqual({ status: 200, body: { periodDays: null, isChoosable: true } })
  expect(await historyOf(bob, { periodDays: 30 })).toEqual({
    status: 403,
    body: {
      error: 'missing_workspace_permission',
      message: 'Your workspace role does not allow this: Change how long chat history is kept',
    },
  })
  expect(await historyOf(alice, { periodDays: 45 })).toEqual({
    status: 400,
    body: {
      error: 'history_period_not_valid',
      message: 'History is kept for 30 or 90 days, 1, 2, 5 or 7 years, or without limit',
    },
  })
  expect(await historyOf(alice, { periodDays: 30 })).toEqual({
    status: 200,
    body: { periodDays: 30, isChoosable: true },
  })
  expect((await workspaceEventsOfType('history.period_changed')).slice(periodChangesBefore)).toEqual([
    { type: 'history.period_changed', actorId: alice, payload: { periodDays: 30 } },
  ])

  await changePlan('starter')
  expect(await historyOf(alice)).toEqual({ status: 200, body: { periodDays: 30, isChoosable: true } })
  expect(await historyOf(alice, { periodDays: 90 })).toEqual({
    status: 200,
    body: { periodDays: 90, isChoosable: true },
  })

  expect(await billedHistoryOf(alice)).toEqual({ status: 200, body: { periodDays: 90, isChoosable: false } })
  expect(await billedHistoryOf(alice, { periodDays: 365 })).toEqual({
    status: 409,
    body: {
      error: 'history_period_set_by_plan',
      message: 'This plan sets how long history is kept: only Enterprise lets an Admin choose',
    },
  })
  await changePlan('team')
  expect(await billedHistoryOf(bob)).toEqual({ status: 200, body: { periodDays: null, isChoosable: false } })
  await changePlan('enterprise')
  expect(await billedHistoryOf(bob)).toEqual({ status: 200, body: { periodDays: 90, isChoosable: true } })
})
