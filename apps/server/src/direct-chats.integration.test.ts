import { afterAll, afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { externalGuestRoleId } from '@spyria/kernel'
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
  newChat,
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

test('the ids of direct messages are kept: no chat is created or started under one', async () => {
  const reservedId = 'dm-taken'
  expect(
    await resultOf(aliceInAcme, 'workspace.createChat', {
      workspaceId: acme,
      id: reservedId,
      name: 'Bob',
      type: 'channel',
      visibility: 'private',
      projectId: null,
    }),
  ).toEqual(failedWith('dm-taken is kept for a direct message'))
  expect(
    await resultOf(aliceInAcme, 'conversation.startRuntimeFromMessage', {
      workspaceId: acme,
      id: `message-${crypto.randomUUID()}`,
      chatId: directChatIdOf(bob, lee),
      messageId: 'message-welcome-1',
    }),
  ).toEqual(failedWith(`${directChatIdOf(bob, lee)} is kept for a direct message`))
  expect(await chatRow(reservedId)).toBeUndefined()
  expect(await chatRow(directChatIdOf(bob, lee))).toBeUndefined()
})

test("openDirectChat refuses a chat under the pair's id that is not their direct message, and adds nobody to it", async () => {
  const takenId = directChatIdOf(bob, lee)
  await newChat({ id: takenId, ownerId: alice, type: 'runtime' })
  expect(await openDirectChat(bobInAcme, lee)).toEqual(
    failedWith('This chat is not a direct message between these two members'),
  )
  expect(await participantsOf(takenId)).toEqual([{ userId: alice, roleId: 'owner' }])
  await database.$client`delete from chat_participants where chat_id = ${takenId}`
  await database.$client`delete from chats where id = ${takenId}`
})

test('a direct message is never archived nor filed in a project: both are refused, and an outsider is answered as if it did not exist', async () => {
  const chatId = directChatIdOf(alice, bob)
  const missingChatId = directChatIdOf(alice, `member-${crypto.randomUUID()}`)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  expect(await resultOf(aliceInAcme, 'workspace.archiveChat', { workspaceId: acme, chatId })).toEqual(
    failedWith('A direct message cannot be archived'),
  )
  expect(await resultOf(leeInAcme, 'workspace.archiveChat', { workspaceId: acme, chatId })).toEqual(
    failedWith(`Chat ${chatId} was not found`),
  )
  expect(await resultOf(leeInAcme, 'workspace.archiveChat', { workspaceId: acme, chatId: missingChatId })).toEqual(
    failedWith(`Chat ${missingChatId} was not found`),
  )
  const leesProjectId = `project-${crypto.randomUUID()}`
  expect(
    await resultOf(leeInAcme, 'workspace.createProject', { workspaceId: acme, id: leesProjectId, name: 'Mine' }),
  ).toEqual(succeeded)
  expect(
    await resultOf(leeInAcme, 'workspace.moveChat', { workspaceId: acme, chatId, projectId: leesProjectId }),
  ).toEqual(failedWith(`Chat ${chatId} was not found`))
  const projectId = `project-${crypto.randomUUID()}`
  expect(
    await resultOf(aliceInAcme, 'workspace.createProject', { workspaceId: acme, id: projectId, name: 'Talks' }),
  ).toEqual(succeeded)
  const alicesProjectOf = () =>
    database.$client`select project_id as "projectId" from chat_participants where chat_id = ${chatId} and user_id = ${alice}`
  expect(await resultOf(aliceInAcme, 'workspace.moveChat', { workspaceId: acme, chatId, projectId })).toEqual(
    failedWith('A direct message stays under DM, outside any project'),
  )
  expect(await alicesProjectOf()).toEqual([{ projectId: null }] as never)
  expect(await resultOf(aliceInAcme, 'workspace.moveChat', { workspaceId: acme, chatId, projectId: null })).toEqual(
    succeeded,
  )
  expect(await chatRow(chatId)).toMatchObject({ archived: false })
})

test('an admin cannot transfer a direct message to someone else', async () => {
  const chatId = directChatIdOf(alice, bob)
  expect(await openDirectChat(aliceInAcme, bob)).toEqual(succeeded)
  expect(await resultOf(aliceInAcme, 'workspace.transferChat', { workspaceId: acme, chatId, ownerId: lee })).toEqual(
    staysBetweenTwo,
  )
  expect(await chatRow(chatId)).toMatchObject({ ownerUserId: alice })
  expect((await participantsOf(chatId)).map(({ userId }) => userId)).not.toContain(lee)
})

test('an external guest opens a direct message only with someone they share a chat with; to them anyone else is not a member', async () => {
  const [leesMembership] =
    await database.$client`select role from memberships where workspace_id = ${acme} and user_id = ${lee}`
  const invoiceBug = 'chat-invoice-bug'
  await database.$client`delete from chat_participants where workspace_id = ${acme} and chat_id = ${invoiceBug} and user_id = ${lee}`
  await database.$client`update memberships set role = ${externalGuestRoleId} where workspace_id = ${acme} and user_id = ${lee}`
  try {
    expect(await openDirectChat(leeInAcme, bob)).toEqual(failedWith(`${bob} is not a member of this workspace`))
    expect(await chatRow(directChatIdOf(bob, lee))).toBeUndefined()
  } finally {
    await database.$client`insert into chat_participants (workspace_id, chat_id, user_id, role_id) values (${acme}, ${invoiceBug}, ${lee}, 'reader') on conflict do nothing`
  }
  try {
    expect(await openDirectChat(leeInAcme, bob)).toEqual(succeeded)
    expect((await participantsOf(directChatIdOf(bob, lee))).map(({ userId }) => userId).toSorted()).toEqual(
      [bob, lee].toSorted(),
    )
  } finally {
    await database.$client`update memberships set role = ${leesMembership?.role} where workspace_id = ${acme} and user_id = ${lee}`
  }
})

test('an admin outside a direct message who tries to transfer it is answered as if it did not exist', async () => {
  const chatId = directChatIdOf(bob, lee)
  const missingChatId = directChatIdOf(bob, `member-${crypto.randomUUID()}`)
  expect(await openDirectChat(leeInAcme, bob)).toEqual(succeeded)
  const transferAsAlice = (id: string) =>
    resultOf(aliceInAcme, 'workspace.transferChat', { workspaceId: acme, chatId: id, ownerId: alice })
  expect(await transferAsAlice(chatId)).toEqual(failedWith(`Chat ${chatId} was not found`))
  expect(await transferAsAlice(missingChatId)).toEqual(failedWith(`Chat ${missingChatId} was not found`))
  expect(await chatRow(chatId)).toMatchObject({ ownerUserId: lee })
})

test('a member removed from the workspace leaves each of their direct messages, with its history, to the other member, whichever of the two opened it', async () => {
  const openedByLee = directChatIdOf(lee, bob)
  const openedByAlice = directChatIdOf(alice, lee)
  expect(await openDirectChat(leeInAcme, bob)).toEqual(succeeded)
  expect(await openDirectChat(aliceInAcme, lee)).toEqual(succeeded)
  expect(await chatRow(openedByLee)).toMatchObject({ ownerUserId: lee })
  expect(await chatRow(openedByAlice)).toMatchObject({ ownerUserId: alice })
  expect(await sendTo(leeInAcme, openedByLee, `message-${crypto.randomUUID()}`, 'Bye Bob')).toEqual(succeeded)
  expect(await sendTo(leeInAcme, openedByAlice, `message-${crypto.randomUUID()}`, 'Bye Alice')).toEqual(succeeded)
  expect(await resultOf(aliceInAcme, 'workspace.removeMember', { workspaceId: acme, memberId: lee })).toEqual(succeeded)
  const bodiesIn = (chatId: string) =>
    database.$client`select body from messages where workspace_id = ${acme} and chat_id = ${chatId} order by seq`.then(
      (rows) => rows.map(({ body }) => body),
    )
  expect(await bodiesIn(openedByLee)).toContain('Bye Bob')
  expect(await bodiesIn(openedByAlice)).toContain('Bye Alice')
  expect((await participantsOf(openedByLee)).map(({ userId }) => userId)).toContain(bob)
  expect((await participantsOf(openedByAlice)).map(({ userId }) => userId)).toEqual([alice])
  expect(await sendTo(bobInAcme, openedByLee, `message-${crypto.randomUUID()}`, 'Still here')).toEqual(succeeded)
  expect(await sendTo(aliceInAcme, openedByAlice, `message-${crypto.randomUUID()}`, 'Still here')).toEqual(succeeded)
})
