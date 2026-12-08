import { expect, test } from 'bun:test'
import { conversationMutators } from '@spyria/conversation/server'
import { createMockSnapshot, type Snapshot } from '@spyria/db'
import { pinnedStepTypes } from '@spyria/db/zero-queries'
import { createZeroStore, type ScopedQueryName } from '@spyria/db/zero-store'
import { type ChatId, chatId, type MemberId, messageId, type WorkspaceId } from '@spyria/kernel'
import { workspaceMutators } from '@spyria/workspace/server'
import {
  acme,
  alice,
  bob,
  globex,
  lee,
  newChat,
  openSharedTestApp,
  openZeroStore,
  rejectionOf,
  waitFor,
  zeroSessionsOf,
} from './testing/testing.ts'

const { database } = await openSharedTestApp()
await database.$client`delete from connection_access`
await database.$client`delete from tool_approvals`
await database.$client`delete from workspace_connections`

const collectionsInStoredOrder = ['messages', 'terminalLines']

const visibleTo = (snapshot: Snapshot, viewerId: MemberId, workspaceIds: readonly WorkspaceId[]): Snapshot => {
  const inWorkspaces = <Row extends { workspaceId: WorkspaceId }>(rows: readonly Row[]) =>
    rows.filter((row) => workspaceIds.includes(row.workspaceId))
  const ownedByViewer = <Row extends { workspaceId: WorkspaceId; memberId: MemberId }>(rows: readonly Row[]) =>
    inWorkspaces(rows).filter((row) => row.memberId === viewerId)
  const keyOf = (workspaceId: WorkspaceId, chatId: ChatId) => `${workspaceId}/${chatId}`
  const participations = new Set(
    snapshot.chatMembers.filter((row) => row.memberId === viewerId).map((row) => keyOf(row.workspaceId, row.chatId)),
  )
  const readableChats = inWorkspaces(snapshot.chats).filter(
    (chat) => chat.visibility === 'public' || participations.has(keyOf(chat.workspaceId, chat.id)),
  )
  const readableChatKeys = new Set(readableChats.map((chat) => keyOf(chat.workspaceId, chat.id)))
  const inReadableChats = <Row extends { workspaceId: WorkspaceId; chatId: ChatId }>(rows: readonly Row[]) =>
    rows.filter((row) => readableChatKeys.has(keyOf(row.workspaceId, row.chatId)))
  const readableMessages = inReadableChats(snapshot.messages)
  const latestMessages = readableChats.flatMap((chat) =>
    readableMessages
      .filter(
        (message) =>
          message.chatId === chat.id &&
          message.workspaceId === chat.workspaceId &&
          (message.kind === 'member' || message.kind === 'agent') &&
          message.deletedAt === null &&
          message.threadRootId === null &&
          message.authorId !== viewerId,
      )
      .toSorted((first, second) => second.seq - first.seq)
      .slice(0, 1)
      .map((message) => ({ ...message, needsReply: false })),
  )
  const latestAgentActivity = readableChats.flatMap((chat) =>
    readableMessages
      .filter(
        (message) =>
          chat.type === 'runtime' &&
          message.chatId === chat.id &&
          message.workspaceId === chat.workspaceId &&
          (message.kind === 'agent' || message.kind === 'step' || message.kind === 'notice') &&
          message.authorId === null,
      )
      .toSorted((first, second) => second.seq - first.seq)
      .slice(0, 1)
      .map((message) => ({ ...message, needsReply: false })),
  )
  const channelKeys = new Set(
    readableChats.filter((chat) => chat.type === 'channel').map((chat) => keyOf(chat.workspaceId, chat.id)),
  )
  const followedThreadReplies = readableMessages
    .filter((root) => root.threadRootId === null && channelKeys.has(keyOf(root.workspaceId, root.chatId)))
    .flatMap((root) => {
      const replies = readableMessages.filter(
        (reply) => reply.workspaceId === root.workspaceId && reply.threadRootId === root.id,
      )
      const isFollowed = root.authorId === viewerId || replies.some((reply) => reply.authorId === viewerId)
      return isFollowed
        ? replies
            .filter((reply) => reply.deletedAt === null && reply.authorId !== null && reply.authorId !== viewerId)
            .toSorted((first, second) => second.seq - first.seq)
            .slice(0, 1)
            .map((reply) => ({ ...reply, needsReply: false }))
        : []
    })
  return {
    ...snapshot,
    workspaces: snapshot.workspaces.filter((workspace) => workspaceIds.includes(workspace.id)),
    memberships: inWorkspaces(snapshot.memberships),
    workspaceRoles: inWorkspaces(snapshot.workspaceRoles),
    projects: inWorkspaces(snapshot.projects).filter((project) => project.ownerId === viewerId),
    chats: readableChats,
    chatRoles: inWorkspaces(snapshot.chatRoles),
    messages: readableMessages,
    latestMessages,
    latestAgentActivity,
    followedThreadReplies,
    pinnedSteps: readableMessages
      .filter((message) => message.kind === 'step' && pinnedStepTypes.includes(message.body))
      .map((message) => ({ ...message, needsReply: false })),
    browserPages: inReadableChats(snapshot.browserPages),
    usageEntries: inReadableChats(snapshot.usageEntries),
    sources: inReadableChats(snapshot.sources),
    chatMembers: inReadableChats(snapshot.chatMembers),
    readMarkers: inReadableChats(ownedByViewer(snapshot.readMarkers)),
    threadReadMarkers: inReadableChats(ownedByViewer(snapshot.threadReadMarkers)),
    llmCredentials: ownedByViewer(snapshot.llmCredentials),
    workspaceConnections: inWorkspaces(snapshot.workspaceConnections),
    toolConnections: ownedByViewer(snapshot.toolConnections),
  }
}

const canonical = (row: unknown) =>
  JSON.stringify(Object.entries(row as object).sort(([first], [second]) => first.localeCompare(second)))
const normalized = (snapshot: Snapshot) =>
  Object.fromEntries(
    Object.entries(snapshot).map(([name, rows]) => [
      name,
      collectionsInStoredOrder.includes(name)
        ? (rows as unknown as { chatId?: string }[]).toSorted((first, second) =>
            (first.chatId ?? '').localeCompare(second.chatId ?? ''),
          )
        : (rows as unknown[]).toSorted((first, second) => canonical(first).localeCompare(canonical(second))),
    ]),
  )

const expectedFor = (viewerId: MemberId, workspaceIds: readonly WorkspaceId[]) =>
  normalized(visibleTo(createMockSnapshot(), viewerId, workspaceIds))
type ZeroStore = Awaited<ReturnType<typeof openZeroStore<ReturnType<typeof createZeroStore>>>>
const chatQueries = (chatId: string): [ScopedQueryName, Record<string, string | number>][] => [
  ['chatMessages', { chatId, limit: 1000, since: 0 }],
  ['chatPinnedSteps', { chatId }],
  ['chatBrowserPages', { chatId }],
  ['chatUsage', { chatId }],
]
const watchChats = async (store: ZeroStore, workspaceId: WorkspaceId, chatIds: readonly string[]) => {
  const watched = chatIds.flatMap(chatQueries)
  for (const [name, args] of watched) store.watch(workspaceId, name, args)
  await waitFor(() => watched.every(([name, args]) => store.scopedStatus(workspaceId, name, args)?.isComplete))
}
const watchReadableChats = (store: ZeroStore) =>
  Promise.all(
    store.read().workspaces.map((workspace) =>
      watchChats(
        store,
        workspace.id,
        store
          .read()
          .chats.filter((chat) => chat.workspaceId === workspace.id)
          .map((chat) => chat.id),
      ),
    ),
  )
const replicaWatcher = await openZeroStore(createZeroStore, alice, [acme, globex])
await watchReadableChats(replicaWatcher)
await waitFor(() => Bun.deepEquals(normalized(replicaWatcher.read()), expectedFor(alice, [acme, globex])))

test.each([
  { viewer: 'Alice', viewerId: alice, workspaceIds: [acme, globex] },
  { viewer: 'Bob', viewerId: bob, workspaceIds: [acme] },
  { viewer: 'Lee', viewerId: lee, workspaceIds: [acme] },
])('$viewer reads through Zero exactly the mock snapshot visible to them', async ({ viewerId, workspaceIds }) => {
  const store = await openZeroStore(createZeroStore, viewerId, workspaceIds)
  await watchReadableChats(store)
  expect(normalized(store.read())).toEqual(expectedFor(viewerId, workspaceIds))
})

test('signing out of a workspace removes its rows but keeps it listed, signing in brings them back', async () => {
  const store = await openZeroStore(createZeroStore, alice, [acme, globex])
  await store.signOut(globex)
  expect(store.signedInWorkspaceIds()).toEqual(new Set([acme]))
  expect(store.read().chats.filter((chat) => chat.workspaceId === globex)).toEqual([])
  expect(store.read().workspaces.map((workspace) => workspace.name)).toEqual(['Acme', 'Globex'])
  const signedOut = await rejectionOf(
    store.mutate(
      globex,
      workspaceMutators.workspace.createProject({ workspaceId: globex, id: 'project-signed-out', name: 'Signed out' }),
    ),
  )
  expect(signedOut.message).toContain('Workspace workspace-globex is not open')
  const [globexSession] = await zeroSessionsOf(alice, [globex])
  if (!globexSession) throw new Error('Alice has no Globex session')
  await store.signIn(globexSession)
  expect(store.signedInWorkspaceIds()).toEqual(new Set([acme, globex]))
  expect(store.read().chats.filter((chat) => chat.workspaceId === globex).length).toBe(2)
})

test('an optimistic message takes the next seq of its chat before the server confirms it', async () => {
  const chat = await newChat({ type: 'channel', visibility: 'private' })
  const store = await openZeroStore(createZeroStore, alice, [acme])
  await waitFor(() => store.read().chats.some((row) => row.id === chat))
  await watchChats(store, acme, [chat])
  const send = (id: string) =>
    store.mutate(acme, conversationMutators.conversation.sendMessage({ workspaceId: acme, id, chatId: chat, text: id }))
  await (await send(`${chat}-confirmed`)).confirmation
  const { confirmation } = await send(`${chat}-optimistic`)
  await Bun.sleep(0)
  const chatMessages = store.read().messages.filter((message) => message.chatId === chat)
  expect(chatMessages.at(-1)).toMatchObject({ id: `${chat}-optimistic`, seq: 2 })
  await confirmation
})

test('the client refuses a mutation the member lacks the permission for, before it reaches the server', async () => {
  const store = await openZeroStore(createZeroStore, lee, [acme])
  const refused = await rejectionOf(
    store.mutate(
      acme,
      conversationMutators.conversation.sendMessage({
        workspaceId: acme,
        id: 'message-reader-posts',
        chatId: 'chat-invoice-bug',
        text: 'Readers cannot post',
      }),
    ),
  )
  expect(refused.message).toContain('You need the chat.post permission on this chat')
  expect(store.read().messages.some((message) => message.id === 'message-reader-posts')).toBe(false)
  expect(await database.query.messages.findFirst({ where: { id: 'message-reader-posts' } })).toBeUndefined()
})

test('posting in a public channel through the client joins the member as Prompter in the replica and in Postgres', async () => {
  const channel = await newChat({ type: 'channel', visibility: 'public' })
  const store = await openZeroStore(createZeroStore, lee, [acme])
  await waitFor(() => store.read().chats.some((row) => row.id === channel))
  const { confirmation } = await store.mutate(
    acme,
    conversationMutators.conversation.sendMessage({
      workspaceId: acme,
      id: `${channel}-lee-joins`,
      chatId: channel,
      text: 'Hello all',
    }),
  )
  const leeInChannel = (rows: readonly { chatId: string; memberId: string; roleId: string }[]) =>
    rows.filter((row) => row.chatId === channel && row.memberId === lee).map((row) => row.roleId)
  expect(leeInChannel(store.read().chatMembers)).toEqual(['prompter'])
  await confirmation
  expect(
    await database.$client`select role_id from chat_participants where chat_id = ${channel} and user_id = ${lee}`,
  ).toEqual([{ role_id: 'prompter' }] as never)
})

test('archiving a project with a chat the member cannot administer is refused in their client, and the server stores nothing', async () => {
  const store = await openZeroStore(createZeroStore, bob, [acme])
  const bobsProject = `project-${crypto.randomUUID()}`
  await (
    await store.mutate(
      acme,
      workspaceMutators.workspace.createProject({ workspaceId: acme, id: bobsProject, name: 'Mine' }),
    )
  ).confirmation
  const bobsChannel = await newChat({ type: 'channel', ownerId: bob })
  const alicesChat = await newChat({ ownerId: alice, participants: [{ memberId: bob, roleId: 'reader' }] })
  await database.$client`
    update chat_participants set project_id = ${bobsProject}
    where user_id = ${bob} and chat_id in (${bobsChannel}, ${alicesChat})`
  const bobsProjectOf = () => store.read().projects.find((project) => project.id === bobsProject)
  await waitFor(
    () =>
      [bobsChannel, alicesChat].every((chat) => store.read().chats.some((row) => row.id === chat)) &&
      store.read().chatMembers.filter((row) => row.memberId === bob && row.projectId === bobsProject).length === 2,
  )
  const refusal = await rejectionOf(
    store.mutate(
      acme,
      workspaceMutators.workspace.archiveProject({
        workspaceId: acme,
        projectId: bobsProject,
        chatsPolicy: 'archive',
      }),
    ),
  )
  expect(refusal.message).toContain('You need the chat.admin permission on this chat')
  expect(bobsProjectOf()?.archived).toBe(false)
  expect(await database.query.projects.findFirst({ where: { id: bobsProject } })).toMatchObject({
    archived: false,
  })
})

test("a member's projects never reach the replica of another member who shares the chats filed in them", async () => {
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  const bobStore = await openZeroStore(createZeroStore, bob, [acme])
  const alicesProject = `project-${crypto.randomUUID()}`
  const sharedChat = await newChat({ ownerId: alice, participants: [{ memberId: bob, roleId: 'reader' }] })
  await (
    await aliceStore.mutate(
      acme,
      workspaceMutators.workspace.createProject({ workspaceId: acme, id: alicesProject, name: 'Private plans' }),
    )
  ).confirmation
  await (
    await aliceStore.mutate(
      acme,
      workspaceMutators.workspace.moveChat({ workspaceId: acme, chatId: sharedChat, projectId: alicesProject }),
    )
  ).confirmation
  await waitFor(() =>
    bobStore.read().chatMembers.some((row) => row.chatId === sharedChat && row.memberId === alice && row.projectId),
  )
  expect(bobStore.read().projects.some((project) => project.id === alicesProject)).toBe(false)
  expect(aliceStore.read().projects.some((project) => project.id === alicesProject)).toBe(true)
})

test('a member invited through the client gets the chat in his replica, and loses it when removed', async () => {
  const chat = await newChat()
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  const bobStore = await openZeroStore(createZeroStore, bob, [acme])
  const bobSees = () => bobStore.read().chats.some((row) => row.id === chat)
  await waitFor(() => aliceStore.read().chats.some((row) => row.id === chat))
  expect(bobSees()).toBe(false)
  const memberChange = { workspaceId: acme, chatId: chat, memberId: bob }
  await (
    await aliceStore.mutate(acme, conversationMutators.conversation.inviteMember({ ...memberChange, roleId: 'reader' }))
  ).confirmation
  await waitFor(bobSees)
  await (await aliceStore.mutate(acme, conversationMutators.conversation.removeMember(memberChange))).confirmation
  await waitFor(() => !bobSees() && bobStore.read().chatMembers.every((row) => row.chatId !== chat))
})

test('a private channel reaches only its participants; one made private through the client leaves the replicas of those who did not join', async () => {
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  const bobStore = await openZeroStore(createZeroStore, bob, [acme])
  const leeStore = await openZeroStore(createZeroStore, lee, [acme])
  const sees = (store: typeof aliceStore, chat: string) => () => store.read().chats.some((row) => row.id === chat)
  const createChannel = async (id: string, visibility: 'public' | 'private') =>
    (
      await aliceStore.mutate(
        acme,
        workspaceMutators.workspace.createChat({
          workspaceId: acme,
          id,
          name: id,
          type: 'channel',
          visibility,
          projectId: null,
        }),
      )
    ).confirmation
  const backroom = `chat-${crypto.randomUUID()}`
  const lounge = `chat-${crypto.randomUUID()}`
  await createChannel(backroom, 'private')
  await createChannel(lounge, 'public')
  await waitFor(() => sees(leeStore, lounge)() && sees(bobStore, lounge)())
  expect(sees(leeStore, backroom)()).toBe(false)
  expect(sees(bobStore, backroom)()).toBe(false)
  await (await bobStore.mutate(acme, conversationMutators.conversation.joinChat({ workspaceId: acme, chatId: lounge })))
    .confirmation
  const changeVisibility = (visibility: 'public' | 'private') =>
    aliceStore.mutate(
      acme,
      workspaceMutators.workspace.changeVisibility({ workspaceId: acme, chatId: lounge, visibility }),
    )
  await (await changeVisibility('private')).confirmation
  await waitFor(() => !sees(leeStore, lounge)())
  expect(sees(bobStore, lounge)()).toBe(true)
  await (await changeVisibility('public')).confirmation
  await waitFor(sees(leeStore, lounge))
})

test('a member’s thread read markers reach only his replica, and only for the chats he can read', async () => {
  const chat = await newChat({
    type: 'channel',
    visibility: 'private',
    participants: [{ memberId: lee, roleId: 'reader' }],
  })
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  const leeStore = await openZeroStore(createZeroStore, lee, [acme])
  await waitFor(() => leeStore.read().chats.some((row) => row.id === chat))
  await watchChats(aliceStore, acme, [chat])
  const post = (fields: { id: string; threadRootId?: string }) =>
    aliceStore.mutate(
      acme,
      conversationMutators.conversation.sendMessage({ workspaceId: acme, chatId: chat, text: 'Hi', ...fields }),
    )
  await (await post({ id: `${chat}-root` })).confirmation
  await (await post({ id: `${chat}-reply`, threadRootId: `${chat}-root` })).confirmation
  await watchChats(leeStore, acme, [chat])
  await waitFor(() => leeStore.read().messages.some((row) => row.id === `${chat}-reply`))
  await (
    await leeStore.mutate(
      acme,
      conversationMutators.conversation.markThreadRead({
        workspaceId: acme,
        chatId: chat,
        threadRootId: `${chat}-root`,
      }),
    )
  ).confirmation
  const markersOf = (store: typeof aliceStore) =>
    store
      .read()
      .threadReadMarkers.filter((row) => row.chatId === chat)
      .map(({ memberId, lastReadSeq }) => ({ memberId, lastReadSeq }))
  await waitFor(() => markersOf(leeStore).length === 1)
  expect(markersOf(leeStore)).toEqual([{ memberId: lee, lastReadSeq: 2 }])
  expect(markersOf(aliceStore)).toEqual([])
  await database.$client`delete from chat_participants where chat_id = ${chat} and user_id = ${lee}`
  await waitFor(() => markersOf(leeStore).length === 0)
  expect(
    await database.$client`select last_read_seq from thread_read_markers where chat_id = ${chat} and user_id = ${lee}`,
  ).toEqual([{ last_read_seq: 2 }] as never)
})

test('a runtime’s origin reaches the readers of its source channel without its private runtime chat, and leaves with the channel', async () => {
  const channel = await newChat({
    type: 'channel',
    visibility: 'private',
    participants: [{ memberId: lee, roleId: 'reader' }],
  })
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  const leeStore = await openZeroStore(createZeroStore, lee, [acme])
  const bobStore = await openZeroStore(createZeroStore, bob, [acme])
  await watchChats(aliceStore, acme, [channel])
  await (
    await aliceStore.mutate(
      acme,
      conversationMutators.conversation.sendMessage({
        workspaceId: acme,
        id: `${channel}-root`,
        chatId: channel,
        text: 'Hi',
      }),
    )
  ).confirmation
  const runtime = `chat-${crypto.randomUUID()}`
  await (
    await aliceStore.mutate(
      acme,
      conversationMutators.conversation.startRuntimeFromMessage({
        workspaceId: acme,
        id: `${runtime}-seed`,
        chatId: runtime,
        messageId: `${channel}-root`,
      }),
    )
  ).confirmation
  const originsOf = (store: typeof aliceStore) =>
    store
      .read()
      .runtimeOrigins.filter((row) => row.chatId === channel)
      .map(({ runtimeChatId, messageId, startedBy }) => ({ runtimeChatId, messageId, startedBy }))
  const origin = { runtimeChatId: chatId(runtime), messageId: messageId(`${channel}-root`), startedBy: alice }
  await waitFor(() => originsOf(leeStore).length === 1)
  expect(originsOf(leeStore)).toEqual([origin])
  expect(originsOf(aliceStore)).toEqual([origin])
  expect(leeStore.read().chats.some((row) => row.id === runtime)).toBe(false)
  expect(originsOf(bobStore)).toEqual([])
  await database.$client`delete from chat_participants where chat_id = ${channel} and user_id = ${lee}`
  await waitFor(() => originsOf(leeStore).length === 0)
})

test('a member watching a chat he cannot read receives none of its messages, steps, pages or usage until he joins it', async () => {
  const chat = await newChat({ type: 'channel', visibility: 'private' })
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  await waitFor(() => aliceStore.read().chats.some((row) => row.id === chat))
  await (
    await aliceStore.mutate(
      acme,
      conversationMutators.conversation.sendMessage({
        workspaceId: acme,
        id: `${chat}-hello`,
        chatId: chat,
        text: 'Hi',
      }),
    )
  ).confirmation
  await database.$client`
    insert into usage_entries (workspace_id, chat_id, month, user_id, model, tokens, cost_micros, calls)
    values (${acme}, ${chat}, ${new Date().toISOString().slice(0, 7)}, ${alice}, 'mistral/codestral-latest', 10, 1000, 1)`
  await database.$client`
    insert into browser_pages (workspace_id, chat_id, url, title, opened_at) values (${acme}, ${chat}, 'u', 'Secret', now())`
  const bobStore = await openZeroStore(createZeroStore, bob, [acme])
  await watchChats(bobStore, acme, [chat])
  bobStore.watch(acme, 'monthUsage', { month: new Date().toISOString().slice(0, 7) })
  const rowsOfChat = () => {
    const read = bobStore.read()
    return [read.messages, read.latestMessages, read.pinnedSteps, read.browserPages, read.usageEntries]
      .flat()
      .filter((row) => row.chatId === chat).length
  }
  await waitFor(
    () =>
      bobStore.scopedStatus(acme, 'monthUsage', { month: new Date().toISOString().slice(0, 7) })?.isComplete === true,
  )
  expect(rowsOfChat()).toBe(0)
  await database.$client`
    insert into chat_participants (workspace_id, chat_id, user_id, role_id) values (${acme}, ${chat}, ${bob}, 'reader')`
  await waitFor(() => rowsOfChat() === 4)
  expect(
    bobStore
      .read()
      .latestMessages.filter((row) => row.chatId === chat)
      .map((row) => row.id),
  ).toEqual([messageId(`${chat}-hello`)])
  await database.$client`delete from chat_participants where chat_id = ${chat} and user_id = ${bob}`
  await waitFor(() => rowsOfChat() === 0)
})

test('a member reads the newest reply by someone else, not deleted, of each thread he started or replied in, only while he can read the channel', async () => {
  const chat = await newChat({
    type: 'channel',
    visibility: 'private',
    participants: [
      { memberId: bob, roleId: 'prompter' },
      { memberId: lee, roleId: 'prompter' },
    ],
  })
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  const bobStore = await openZeroStore(createZeroStore, bob, [acme])
  const leeStore = await openZeroStore(createZeroStore, lee, [acme])
  const send = async (store: ZeroStore, id: string, threadRootId?: string) =>
    (
      await store.mutate(
        acme,
        conversationMutators.conversation.sendMessage({
          workspaceId: acme,
          id: `${chat}-${id}`,
          chatId: chat,
          text: id,
          ...(threadRootId && { threadRootId: `${chat}-${threadRootId}` }),
        }),
      )
    ).confirmation
  const followedOf = (store: ZeroStore) =>
    store
      .read()
      .followedThreadReplies.filter((reply) => reply.chatId === chat)
      .map((reply) => reply.id)
      .sort()
  const followsExactly = (store: ZeroStore, name: string | null) =>
    JSON.stringify(followedOf(store)) === JSON.stringify(name ? [`${chat}-${name}`] : [])
  await waitFor(() =>
    [aliceStore, bobStore, leeStore].every((store) => store.read().chats.some((row) => row.id === chat)),
  )
  await send(aliceStore, 'alice-root')
  await send(leeStore, 'lee-root')
  for (const replier of [aliceStore, bobStore]) {
    await watchChats(replier, acme, [chat])
    await waitFor(() =>
      [`${chat}-alice-root`, `${chat}-lee-root`].every((id) =>
        replier.read().messages.some((message) => message.id === id),
      ),
    )
  }
  await send(bobStore, 'bob-first', 'alice-root')
  await send(bobStore, 'bob-in-lee-thread', 'lee-root')
  await send(aliceStore, 'alice-reply', 'alice-root')
  await send(bobStore, 'bob-second', 'alice-root')
  await waitFor(() => followsExactly(aliceStore, 'bob-second'))
  await waitFor(() => followsExactly(leeStore, 'bob-in-lee-thread'))
  await waitFor(() => followsExactly(bobStore, 'alice-reply'))
  await (
    await bobStore.mutate(
      acme,
      conversationMutators.conversation.deleteMessage({ workspaceId: acme, messageId: `${chat}-bob-second` }),
    )
  ).confirmation
  await waitFor(() => followsExactly(aliceStore, 'bob-first'))
  await database.$client`delete from chat_participants where chat_id = ${chat} and user_id = ${alice}`
  await waitFor(() => followsExactly(aliceStore, null))
})

test('a member searching messages finds none from a private chat he cannot read until he joins it, accented capitals match their lower case, and a wildcard matches only itself', async () => {
  const chat = await newChat({ type: 'channel', visibility: 'private' })
  const aliceStore = await openZeroStore(createZeroStore, alice, [acme])
  await waitFor(() => aliceStore.read().chats.some((row) => row.id === chat))
  const send = async (id: string, text: string) =>
    (
      await aliceStore.mutate(
        acme,
        conversationMutators.conversation.sendMessage({ workspaceId: acme, id: `${chat}-${id}`, chatId: chat, text }),
      )
    ).confirmation
  await send('figures', 'The quarterly figures stay between us')
  await send('summer', "L'ÉTÉ arrive, puis l'Été indien")
  const bobStore = await openZeroStore(createZeroStore, bob, [acme])
  const searchedIds = async (text: string) => {
    bobStore.watch(acme, 'searchMessages', { text })
    await waitFor(() => bobStore.scopedStatus(acme, 'searchMessages', { text })?.isComplete === true)
    return (bobStore.scopedStatus(acme, 'searchMessages', { text })?.rows ?? []).map(
      (row) => (row as { id: string }).id,
    )
  }
  expect(await searchedIds('QUARTERLY figures')).toEqual([])
  await database.$client`
    insert into chat_participants (workspace_id, chat_id, user_id, role_id) values (${acme}, ${chat}, ${bob}, 'reader')`
  await waitFor(async () => (await searchedIds('QUARTERLY figures')).length === 1)
  expect(await searchedIds('QUARTERLY figures')).toEqual([`${chat}-figures`])
  expect(await searchedIds('été')).toEqual([`${chat}-summer`])
  expect(await searchedIds('%%')).toEqual([])
})
