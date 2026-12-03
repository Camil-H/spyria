import { afterAll, afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { websocket } from 'hono/bun'
import { createAgentBridge } from './agent-bridge/bridge.ts'
import { createApp } from './app.ts'
import { createModelCallRelay } from './llm-relay.ts'
import { createRateLimiter, rateBudgets } from './rate-limits.ts'
import { createRuntimeHostGateway } from './runtime-hosts/gateway.ts'
import { fakeAgentLlm } from './testing/fake-llm.ts'
import {
  acme,
  aliceInAcme,
  bob,
  bobInAcme,
  createFakeHosts,
  failedWith,
  lee,
  mcpCall,
  newChat,
  openSharedTestApp,
  replyTo,
  requestMutation,
  rpcOf,
  runtimeTurn,
  sendTo,
  succeeded,
  testAuthSettings,
  testSecretsKeyring,
  textOf,
} from './testing/testing.ts'

setDefaultTimeout(30_000)
const { database, port, llmGateway, resultOf } = await openSharedTestApp()
const { fakeHost, disconnectFakeHosts } = createFakeHosts({ port, database })
afterEach(() => disconnectFakeHosts())
afterAll(() => disconnectFakeHosts())

const postMessage = async (host: Parameters<typeof mcpCall>[0], token: string, input: object) => {
  const { result } = await mcpCall(
    host,
    token,
    rpcOf('tools/call', { name: 'post_message', arguments: input }),
    {},
    undefined,
    '/mcp/spyria',
  )
  return { text: textOf(result), isError: result.isError }
}
const postedIdOf = (text: string) => text.match(/message id (\S+)\)$/)?.[1] ?? ''
const rootMessage = async (chatId: string) => {
  const id = `message-${crypto.randomUUID()}`
  expect(await sendTo(aliceInAcme, chatId, id, 'Release notes')).toEqual(succeeded)
  return id
}

test('an agent posts in a channel and replies in its thread as Agent from its prompter, recorded as the agent on their behalf', async () => {
  const channel = await newChat({ type: 'channel' })
  const root = await rootMessage(channel)
  const host = await fakeHost('Channel posts host')
  const { chatId: runtimeChatId, token } = await runtimeTurn(host, bob)

  const posted = await postMessage(host, token, { chatId: channel, text: 'The build is green' })
  expect(posted.text).toMatch(/^Posted in the channel as Agent from Bob \(message id [\w-]+\)$/)
  expect(posted.isError).toBe(false)
  const replied = await postMessage(host, token, { chatId: channel, text: 'Fixed in #12', threadId: root })
  expect(replied.text).toStartWith('Replied in the thread as Agent from Bob')
  expect(replied.isError).toBe(false)

  const rows = await database.$client`
    select message.id, message.kind, message.author_id, message.body, message.thread_root_id,
      event.actor, event.actor_kind, event.on_behalf_of
    from messages message join events event on event.id = message.id and event.chat_id = message.chat_id
    where message.chat_id = ${channel} and message.kind = 'agent' order by message.seq`
  expect(rows.map((row) => ({ ...row }))).toEqual([
    {
      id: postedIdOf(posted.text),
      kind: 'agent',
      author_id: bob,
      body: 'The build is green',
      thread_root_id: null,
      actor: runtimeChatId,
      actor_kind: 'agent',
      on_behalf_of: bob,
    },
    {
      id: postedIdOf(replied.text),
      kind: 'agent',
      author_id: bob,
      body: 'Fixed in #12',
      thread_root_id: root,
      actor: runtimeChatId,
      actor_kind: 'agent',
      on_behalf_of: bob,
    },
  ])
  const participants = await database.$client`
    select user_id from chat_participants where chat_id = ${channel} order by user_id`
  expect(participants.map(({ user_id }) => user_id)).toEqual([aliceInAcme.userId])

  const { result } = await mcpCall(
    host,
    token,
    rpcOf('tools/call', { name: 'read_public_chat', arguments: { chatId: channel } }),
    {},
    undefined,
    '/mcp/spyria',
  )
  expect(textOf(result)).toContain(`[${postedIdOf(posted.text)}] Agent from Bob at`)

  const calls = await database.$client`
    select read_only, status from tool_calls where chat_id = ${runtimeChatId} and tool = 'post_message'`
  expect(calls.map((call) => ({ ...call }))).toEqual([
    { read_only: null, status: 'succeeded' },
    { read_only: null, status: 'succeeded' },
  ])
})

test('an agent cannot post where its prompter cannot: a private channel they are not in, a channel they only read, an AI chat, an archived channel, or a thread that is a reply, deleted or in another channel', async () => {
  const privateChannel = await newChat({ type: 'channel', visibility: 'private' })
  const readOnlyChannel = await newChat({
    type: 'channel',
    visibility: 'private',
    participants: [{ memberId: lee, roleId: 'reader' }],
  })
  const aiChat = await newChat({ type: 'runtime', visibility: 'public' })
  const archivedChannel = await newChat({ type: 'channel' })
  await database.$client`update chats set archived = true where id = ${archivedChannel}`
  const channel = await newChat({ type: 'channel' })
  const root = await rootMessage(channel)
  const threadReply = `message-${crypto.randomUUID()}`
  expect(await replyTo(aliceInAcme, channel, root, threadReply)).toEqual(succeeded)
  const deletedRoot = await rootMessage(channel)
  expect(
    await resultOf(aliceInAcme, 'conversation.deleteMessage', { workspaceId: acme, messageId: deletedRoot }),
  ).toEqual(succeeded)
  const otherChannelRoot = await rootMessage(await newChat({ type: 'channel' }))
  const host = await fakeHost('Refused channel posts host')
  const { token } = await runtimeTurn(host, lee)

  const refusals = [
    [{ chatId: privateChannel, text: 'Hi' }, 'No channel the member who prompted can see has this id'],
    [{ chatId: 'chat-general', text: 'Hi' }, 'No channel the member who prompted can see has this id'],
    [{ chatId: readOnlyChannel, text: 'Hi' }, 'Lee can only read this channel'],
    [{ chatId: aiChat, text: 'Hi' }, 'Messages are posted in channels only, not in AI chats'],
    [{ chatId: archivedChannel, text: 'Hi' }, 'This channel is archived'],
    [
      { chatId: channel, text: 'Hi', threadId: threadReply },
      'No thread of this channel starts with the message given in threadId',
    ],
    [
      { chatId: channel, text: 'Hi', threadId: deletedRoot },
      'No thread of this channel starts with the message given in threadId',
    ],
    [
      { chatId: channel, text: 'Hi', threadId: otherChannelRoot },
      'No thread of this channel starts with the message given in threadId',
    ],
    [{ chatId: channel, text: ' ' }, 'Give the text of the message'],
  ] as const
  for (const [input, text] of refusals) expect(await postMessage(host, token, input)).toEqual({ text, isError: true })
  const written = await database.$client`
    select 1 from messages where workspace_id = ${acme} and kind = 'agent' and author_id = ${lee}`
  expect(written).toHaveLength(0)
})

test('an agent cannot post once its prompter has left the workspace', async () => {
  const channel = await newChat({ type: 'channel' })
  const host = await fakeHost('Left prompter posts host')
  const { token } = await runtimeTurn(host, lee)
  await database.$client`update memberships set removed_at = now() where workspace_id = ${acme} and user_id = ${lee}`
  try {
    expect(await postMessage(host, token, { chatId: channel, text: 'Hi' })).toEqual({
      text: 'The member who prompted is no longer in this workspace',
      isError: true,
    })
  } finally {
    await database.$client`update memberships set removed_at = null where workspace_id = ${acme} and user_id = ${lee}`
  }
})

test("an agent's posts and its prompter's own messages share one message rate limit, which refuses both once spent and which a refused post does not spend", async () => {
  const frozenAt = Date.now()
  const limit = createRateLimiter(
    { ...rateBudgets, messages: { count: 2, perMilliseconds: 60_000, per: 'member' } },
    () => frozenAt,
  )
  const refusal = 'Too many requests: try again in 30 seconds.'
  const runtimeHosts = createRuntimeHostGateway({
    secretsKeyring: testSecretsKeyring,
    databases: () => [database],
    relayModelCall: createModelCallRelay({ llmGateway, agentBridge: () => agentBridge, limit }),
  })
  const agentBridge = createAgentBridge({ sandboxProvider: runtimeHosts.sandboxProvider, llm: fakeAgentLlm })
  const limitedApp = createApp({
    database,
    ...testAuthSettings,
    rateLimiter: limit,
    llmGateway,
    runtimeHosts,
    agentBridge,
  })
  const server = Bun.serve({ port: 0, fetch: limitedApp.fetch, websocket })
  const hosts = createFakeHosts({ port: Number(server.port), database })
  try {
    const channel = await newChat({ type: 'channel' })
    const host = await hosts.fakeHost('Rate limited posts host')
    const { token } = await runtimeTurn(host, bob)
    const privateChannel = await newChat({ type: 'channel', visibility: 'private' })
    expect((await postMessage(host, token, { chatId: privateChannel, text: 'Hi' })).text).toBe(
      'No channel the member who prompted can see has this id',
    )
    expect((await postMessage(host, token, { chatId: channel, text: 'Hi', threadId: 'message-unknown' })).text).toBe(
      'No thread of this channel starts with the message given in threadId',
    )
    const sendAsBob = (id: string) =>
      requestMutation(limitedApp, database, bobInAcme, 'conversation.sendMessage', {
        workspaceId: acme,
        chatId: channel,
        id,
        text: 'Own message',
      })
    expect(await sendAsBob(`message-${crypto.randomUUID()}`)).toEqual(succeeded)
    expect((await postMessage(host, token, { chatId: channel, text: 'First' })).isError).toBe(false)
    const refused = await postMessage(host, token, { chatId: channel, text: 'Second' })
    expect(refused).toEqual({ text: refusal, isError: true })
    const bodies = await database.$client`select body from messages where chat_id = ${channel} and kind = 'agent'`
    expect(bodies.map(({ body }) => body)).toEqual(['First'])
    expect(await sendAsBob(`message-${crypto.randomUUID()}`)).toEqual(failedWith(refusal))
  } finally {
    await hosts.disconnectFakeHosts()
    void server.stop(true)
  }
})
