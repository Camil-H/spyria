import { afterAll, afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import {
  acme,
  alice,
  aliceInAcme,
  bob,
  bobInAcme,
  createFakeHosts,
  failedWith,
  lee,
  leeInAcme,
  mcpCall,
  missingPermission,
  openSharedTestApp,
  rpcOf,
  runtimeTurn,
  sendTo,
  succeeded,
  textOf,
} from './testing/testing.ts'

setDefaultTimeout(30_000)
const { database, port, resultOf, chatRow, changesOf } = await openSharedTestApp()
const { fakeHost, disconnectFakeHosts } = createFakeHosts({ port, database })
afterEach(() => disconnectFakeHosts())
afterAll(() => disconnectFakeHosts())

const directChatIdOf = (firstId: string, secondId: string) => `dm-${[firstId, secondId].toSorted().join('-')}`
const staysBetweenTwo = failedWith('A direct message stays between its two members')
const participantsOf = (chatId: string) =>
  database.$client`select user_id as "userId", role_id as "roleId" from chat_participants where chat_id = ${chatId} order by user_id`.then(
    (rows) => [...rows],
  )
const openDirectChat = (member: typeof aliceInAcme, memberId: string) =>
  resultOf(member, 'workspace.openDirectChat', { workspaceId: member.workspaceId, memberId })
const openedBetweenAliceAndLee = async () => {
  expect(await openDirectChat(aliceInAcme, lee)).toEqual(succeeded)
  return directChatIdOf(alice, lee)
}
const spyriaCall = async (host: Parameters<typeof mcpCall>[0], token: string, name: string, input: object) => {
  const { result } = await mcpCall(
    host,
    token,
    rpcOf('tools/call', { name, arguments: input }),
    {},
    undefined,
    '/mcp/spyria',
  )
  return { text: textOf(result), isError: result.isError }
}

test('openDirectChat makes one direct channel for a pair of members, with both as participants, and opening it again from either side adds nothing', async () => {
  const chatId = directChatIdOf(alice, bob)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  expect(await chatRow(chatId)).toMatchObject({
    workspaceId: acme,
    type: 'channel',
    visibility: 'direct',
    ownerUserId: alice,
    archived: false,
  })
  expect(await participantsOf(chatId)).toEqual(
    [
      { userId: alice, roleId: 'owner' },
      { userId: bob, roleId: 'prompter' },
    ].toSorted((first, second) => first.userId.localeCompare(second.userId)),
  )
  const changes = await changesOf(chatId)
  expect(changes.map(({ type }) => type)).toEqual(['chat.created', 'member.invited'])

  expect(await openDirectChat(bobInAcme, alice)).toEqual(succeeded)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  expect(await changesOf(chatId)).toEqual(changes)
})

test('openDirectChat brings back the member who left the direct message', async () => {
  const chatId = await openedBetweenAliceAndLee()
  expect(await resultOf(leeInAcme, 'conversation.leaveChat', { workspaceId: acme, chatId })).toEqual(succeeded)
  expect(await openDirectChat(leeInAcme, alice)).toEqual(succeeded)
  expect((await participantsOf(chatId)).map(({ userId }) => userId).toSorted()).toEqual([alice, lee].toSorted())
})

test('openDirectChat refuses a direct message with oneself or with someone who is not a member of the workspace', async () => {
  expect(await openDirectChat(aliceInAcme, alice)).toEqual(failedWith('A direct message is with another member'))
  expect(await openDirectChat(aliceInAcme, 'user-nobody')).toEqual(
    failedWith('user-nobody is not a member of this workspace'),
  )
  expect(await chatRow(directChatIdOf(alice, 'user-nobody'))).toBeUndefined()
})

test('a member outside a direct message can neither read nor post in it', async () => {
  const chatId = directChatIdOf(alice, bob)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  expect(await sendTo(leeInAcme, chatId, `message-${crypto.randomUUID()}`, 'Hi')).toEqual(
    missingPermission('chat.post'),
  )
  expect(await resultOf(leeInAcme, 'conversation.joinChat', { workspaceId: acme, chatId })).toEqual(
    missingPermission('chat.read'),
  )
})

test('a direct message stays between its two members: no invite, removal, role change or change of visibility', async () => {
  const chatId = directChatIdOf(alice, bob)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  const before = await changesOf(chatId)
  expect(
    await resultOf(aliceInAcme, 'conversation.inviteMember', {
      workspaceId: acme,
      chatId,
      memberId: lee,
      roleId: 'reader',
    }),
  ).toEqual(staysBetweenTwo)
  expect(
    await resultOf(aliceInAcme, 'conversation.removeMember', { workspaceId: acme, chatId, memberId: bob }),
  ).toEqual(staysBetweenTwo)
  expect(
    await resultOf(aliceInAcme, 'conversation.changeMemberRole', {
      workspaceId: acme,
      chatId,
      memberId: bob,
      roleId: 'reader',
    }),
  ).toEqual(staysBetweenTwo)
  expect(
    await resultOf(aliceInAcme, 'workspace.changeVisibility', { workspaceId: acme, chatId, visibility: 'public' }),
  ).toEqual(staysBetweenTwo)
  expect(await chatRow(chatId)).toMatchObject({ visibility: 'direct' })
  expect(await changesOf(chatId)).toEqual(before)
})

test('no AI chat starts from a message of a direct message', async () => {
  const chatId = directChatIdOf(alice, bob)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  const message = `message-${crypto.randomUUID()}`
  expect(await sendTo(aliceInAcme, chatId, message, 'Just between us')).toEqual(succeeded)
  const runtimeChatId = `chat-${crypto.randomUUID()}`
  expect(
    await resultOf(aliceInAcme, 'conversation.startRuntimeFromMessage', {
      workspaceId: acme,
      id: `message-${crypto.randomUUID()}`,
      chatId: runtimeChatId,
      messageId: message,
    }),
  ).toEqual(failedWith('Agents can never reach a direct message'))
  expect(await chatRow(runtimeChatId)).toBeUndefined()
})

test("an agent prompted by a member of a direct message can neither post in it nor find it among the workspace's chats", async () => {
  const word = `wombat${crypto.randomUUID().slice(0, 8)}`
  const chatId = directChatIdOf(alice, bob)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  expect(await sendTo(aliceInAcme, chatId, `message-${crypto.randomUUID()}`, `The ${word} plan`)).toEqual(succeeded)
  const host = await fakeHost('Direct chats host')
  const { token } = await runtimeTurn(host, alice)

  expect(await spyriaCall(host, token, 'post_message', { chatId, text: 'Hello from the agent' })).toEqual({
    text: 'No channel the member who prompted can see has this id',
    isError: true,
  })
  expect((await spyriaCall(host, token, 'list_public_chats', {})).text).not.toContain(chatId)
  expect((await spyriaCall(host, token, 'search_public_chats', { query: word })).text).toBe(
    'No message of a public chat matches.',
  )
  expect(await spyriaCall(host, token, 'read_public_chat', { chatId })).toMatchObject({ isError: true })
  const agentMessages = await database.$client`select id from messages where chat_id = ${chatId} and kind = 'agent'`
  expect([...agentMessages]).toEqual([])
})
