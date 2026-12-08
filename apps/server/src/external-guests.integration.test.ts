import { afterAll, afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { schema } from '@spyria/db/zero'
import { createZeroStore } from '@spyria/db/zero-store'
import { chatId, externalGuestRoleId, memberId, projectId } from '@spyria/kernel'
import { findLiveSessions, openSessions, sessionJobs } from './auth/sessions.ts'
import {
  acme,
  addLlmKey,
  alice,
  aliceInAcme,
  bob,
  createFakeHosts,
  failedWith,
  lee,
  mcpCall,
  missingPermission,
  newChat,
  openSharedTestApp,
  openZeroStore,
  rpcOf,
  runtimeTurn,
  sendTo,
  succeeded,
  textOf,
  workspaceEventsOf,
} from './testing/testing.ts'

setDefaultTimeout(30_000)
const { database, port, resultOf } = await openSharedTestApp()
const { fakeHost, disconnectFakeHosts } = createFakeHosts({ port, database })
afterEach(() => disconnectFakeHosts())
afterAll(() => disconnectFakeHosts())

const dana = memberId('user-dana')
await database.$client`insert into users (id, email) values (${dana}, 'dana@example.com')`
await database.$client`
  insert into memberships (workspace_id, user_id, role, display_name) values (${acme}, ${dana}, 'member', 'Dana')`
await database.$client`update memberships set role = ${externalGuestRoleId} where workspace_id = ${acme} and user_id = ${lee}`
const leeAsGuest = { workspaceId: acme, userId: lee }

const participantRoleOf = async (chatId: string, userId: string) =>
  (
    await database.$client<{ role_id: string }[]>`
    select role_id from chat_participants where chat_id = ${chatId} and user_id = ${userId}`
  )[0]?.role_id

test('As an external guest, I sync only the chats I am in, their projects and the members I share a chat with', async () => {
  const guestStore = await openZeroStore(createZeroStore, lee, [acme])
  const guestChats = guestStore.read().chats.filter((chat) => chat.workspaceId === acme)
  expect(guestChats.map((chat) => chat.id)).toEqual([chatId('chat-invoice-bug')])
  const guestMembers = guestStore.read().memberships.filter((membership) => membership.workspaceId === acme)
  expect(guestMembers.map((membership) => membership.memberId).toSorted()).toEqual([alice, bob, lee].toSorted())
  expect(JSON.stringify(guestStore.read())).not.toContain('dana@example.com')
  const guestProjects = guestStore.read().projects.filter((project) => project.workspaceId === acme)
  expect(guestProjects.map((project) => project.id)).toEqual([projectId('project-billing')])

  const memberStore = await openZeroStore(createZeroStore, bob, [acme])
  expect(memberStore.read().chats.some((chat) => chat.id === 'chat-standup')).toBe(true)
  expect(memberStore.read().memberships.map((membership) => membership.memberId)).toContain(dana)
  expect(memberStore.read().projects.map((project) => project.id)).toContain(projectId('project-onboarding'))
})

test('As an external guest, I can neither post in nor join a public channel I am not in, and post in one I was added to', async () => {
  expect(await sendTo(leeAsGuest, 'chat-standup', `message-${crypto.randomUUID()}`, 'Hello')).toEqual(
    missingPermission('chat.post'),
  )
  expect(await resultOf(leeAsGuest, 'conversation.joinChat', { workspaceId: acme, chatId: 'chat-standup' })).toEqual(
    missingPermission('chat.read'),
  )
  expect(await participantRoleOf('chat-standup', lee)).toBeUndefined()

  const channel = await newChat({ type: 'channel', participants: [{ memberId: lee, roleId: 'prompter' }] })
  expect(await sendTo(leeAsGuest, channel, `message-${crypto.randomUUID()}`, 'Hello')).toEqual(succeeded)
})

test('an external guest can be removed from a public channel, where a member stays open to everyone', async () => {
  const channel = await newChat({
    type: 'channel',
    participants: [
      { memberId: lee, roleId: 'prompter' },
      { memberId: bob, roleId: 'prompter' },
    ],
  })
  const remove = (memberId: string) =>
    resultOf(aliceInAcme, 'conversation.removeMember', { workspaceId: acme, chatId: channel, memberId })
  expect(await remove(lee)).toEqual(succeeded)
  expect(await participantRoleOf(channel, lee)).toBeUndefined()
  expect(await remove(bob)).toEqual(
    failedWith('Everyone can read and post in a public chat; make it private to restrict someone'),
  )
})

test('a role change never turns a member into an external guest or back, while an invite does', async () => {
  const changeRole = (memberId: string, role: string) =>
    resultOf(aliceInAcme, 'workspace.changeMemberRole', { workspaceId: acme, memberId, role })
  const refusal = failedWith(
    'An external guest becomes a member, or a member an external guest, only by being removed and invited again',
  )
  expect(await changeRole(lee, 'member')).toEqual(refusal)
  expect(await changeRole(bob, externalGuestRoleId)).toEqual(refusal)
  const workspaceRoleOf = async (userId: string) =>
    (
      await database.$client<{ role: string }[]>`
      select role from memberships where workspace_id = ${acme} and user_id = ${userId}`
    )[0]?.role
  expect([await workspaceRoleOf(lee), await workspaceRoleOf(bob)]).toEqual([externalGuestRoleId, 'member'])

  expect(
    await resultOf(aliceInAcme, 'workspace.inviteMember', {
      workspaceId: acme,
      id: crypto.randomUUID(),
      email: 'contractor@example.org',
      role: externalGuestRoleId,
    }),
  ).toEqual(succeeded)
  expect(
    await database.$client`select role from invitations where email = 'contractor@example.org' and accepted_at is null`,
  ).toEqual([{ role: externalGuestRoleId }] as never)
})

test('the public chat tools answer an external guest with the public chats they are in, and nothing of the others', async () => {
  const word = `wombat${crypto.randomUUID().slice(0, 8)}`
  const guestsChannel = await newChat({ type: 'channel', participants: [{ memberId: lee, roleId: 'prompter' }] })
  const othersChannel = await newChat({ type: 'channel' })
  for (const channel of [guestsChannel, othersChannel])
    expect(await sendTo(aliceInAcme, channel, `message-${crypto.randomUUID()}`, `The ${word} plan`)).toEqual(succeeded)
  const host = await fakeHost('External guest host')
  const { token } = await runtimeTurn(host, lee)
  const call = async (name: string, input: object) => {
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

  const list = await call('list_public_chats', {})
  expect(list.isError).toBe(false)
  expect(list.text).toContain(`id ${guestsChannel}`)
  for (const hidden of [othersChannel, 'chat-standup']) expect(list.text).not.toContain(`id ${hidden}`)

  const search = await call('search_public_chats', { query: word })
  expect(search.isError).toBe(false)
  expect(search.text).toContain(guestsChannel)
  expect(search.text).not.toContain(othersChannel)

  expect(await call('read_public_chat', { chatId: othersChannel })).toEqual({
    text: 'No public chat of this workspace has this id; list them with list_public_chats',
    isError: true,
  })
  expect((await call('read_public_chat', { chatId: guestsChannel })).text).toContain(`The ${word} plan`)
})

test("a member who manages members changes when an external guest's access ends, and once it has ended the guest's sessions stop", async () => {
  const changeAccess = (actor: { workspaceId: string; userId: string }, memberId: string, accessDays: number | null) =>
    resultOf(actor, 'workspace.changeGuestAccess', { workspaceId: acme, memberId, accessDays })
  const accessEndOf = async (userId: string) =>
    (
      await database.$client<{ accessExpiresAt: number | null }[]>`
      select (extract(epoch from access_expires_at) * 1000)::float8 as "accessExpiresAt" from memberships
      where workspace_id = ${acme} and user_id = ${userId}`
    )[0]?.accessExpiresAt
  expect(await changeAccess({ workspaceId: acme, userId: bob }, lee, 30)).toEqual(
    failedWith('Your workspace role does not allow this: Change roles and remove members'),
  )
  expect(await changeAccess(aliceInAcme, bob, 30)).toEqual(
    failedWith('Only an external guest has an end to their access'),
  )
  expect(await changeAccess(aliceInAcme, lee, 0)).toEqual(failedWith('Access ends after 1 to 3650 days, not 0'))

  const before = Date.now()
  expect(await changeAccess(aliceInAcme, lee, 30)).toEqual(succeeded)
  const accessEnd = (await accessEndOf(lee)) ?? 0
  const thirtyDays = 30 * 24 * 60 * 60 * 1000
  expect(accessEnd).toBeGreaterThanOrEqual(before + thirtyDays)
  expect(accessEnd).toBeLessThanOrEqual(Date.now() + thirtyDays)
  expect(await workspaceEventsOf(database)).toContainEqual({
    type: 'member.access_changed',
    actorId: alice,
    payload: { memberId: lee, accessExpiresAt: accessEnd },
  })

  const guestSessions = await openSessions(database, lee, acme)
  expect(guestSessions).toHaveLength(1)
  await database.$client`
    update memberships set access_expires_at = now() - interval '1 second' where workspace_id = ${acme} and user_id = ${lee}`
  expect(await openSessions(database, lee, acme)).toHaveLength(0)
  expect(
    await findLiveSessions(
      database,
      guestSessions.map(({ workspaceId, sessionId }) => [workspaceId, sessionId]),
    ),
  ).toEqual([])
  expect(await changeAccess(aliceInAcme, lee, null)).toEqual(succeeded)
  expect(await accessEndOf(lee)).toBeNull()
  expect(
    await findLiveSessions(
      database,
      guestSessions.map(({ workspaceId, sessionId }) => [workspaceId, sessionId]),
    ),
  ).toHaveLength(1)
})

test('an invite sets an end to access only for an external guest', async () => {
  const inviteWithAccess = (email: string, role: string) =>
    resultOf(aliceInAcme, 'workspace.inviteMember', {
      workspaceId: acme,
      id: crypto.randomUUID(),
      email,
      role,
      accessDays: 90,
    })
  expect(await inviteWithAccess('nina@example.com', 'member')).toEqual(
    failedWith('Only an external guest has an end to their access'),
  )
  expect(await inviteWithAccess('nina@example.com', externalGuestRoleId)).toEqual(succeeded)
  const [invitation] = await database.$client<{ days: number }[]>`
    select extract(day from access_expires_at - created_at)::int as days from invitations where email = 'nina@example.com'`
  expect(invitation).toEqual({ days: 90 })
})

test('an external guest neither creates, renames nor archives a project, nor puts a chat in one, while a member does', async () => {
  const refusal = failedWith("An external guest cannot change the workspace's projects or put chats in them")
  const projectNamesAndStates = async () => [
    ...(await database.$client<{ id: string; name: string; archived: boolean }[]>`
      select id, name, archived from projects where workspace_id = ${acme} order by id`),
  ]
  const before = await projectNamesAndStates()
  const guestsChat = await newChat({ ownerId: lee })
  const asGuest = (name: string, args: Record<string, unknown>) =>
    resultOf(leeAsGuest, `workspace.${name}`, { workspaceId: acme, ...args })
  expect(await asGuest('createProject', { id: 'project-guest', name: 'Guest project' })).toEqual(refusal)
  expect(await asGuest('renameProject', { projectId: 'project-billing', name: 'Renamed' })).toEqual(refusal)
  for (const chatsPolicy of ['release', 'archive'])
    expect(await asGuest('archiveProject', { projectId: 'project-billing', chatsPolicy })).toEqual(refusal)
  expect(await asGuest('moveChat', { chatId: guestsChat, projectId: 'project-billing' })).toEqual(refusal)
  expect(
    await asGuest('createChat', {
      id: `chat-${crypto.randomUUID()}`,
      name: 'Mine',
      type: 'runtime',
      projectId: 'project-billing',
    }),
  ).toEqual(refusal)
  expect(await projectNamesAndStates()).toEqual(before)
  expect((await database.$client`select project_id from chats where id = ${guestsChat}`)[0]).toEqual({
    project_id: null,
  })

  expect(
    await asGuest('createChat', { id: `chat-${crypto.randomUUID()}`, name: 'Loose', type: 'runtime', projectId: null }),
  ).toEqual(succeeded)
  expect(
    await resultOf({ workspaceId: acme, userId: bob }, 'workspace.renameProject', {
      workspaceId: acme,
      projectId: 'project-billing',
      name: 'Billing and invoices',
    }),
  ).toEqual(succeeded)
})

test('the daily session sweep deletes the sessions of a guest whose access ended, so extending it later asks for a new sign-in', async () => {
  const [guestSession] = await openSessions(database, lee, acme)
  const [memberSession] = await openSessions(database, alice, acme)
  if (!guestSession || !memberSession) throw new Error('Lee and Alice need a session in Acme')
  const sessionIdsOf = (userId: string) =>
    database.$client<{ id: string }[]>`select id from sessions where workspace_id = ${acme} and user_id = ${userId}`
  await database.$client`
    update memberships set access_expires_at = now() - interval '1 second' where workspace_id = ${acme} and user_id = ${lee}`
  await zeroDrizzle(schema, database).transaction((tx) => sessionJobs['sessions.sweep'](tx, acme))
  expect(await sessionIdsOf(lee)).toHaveLength(0)
  expect((await sessionIdsOf(alice)).map(({ id }) => id)).toContain(memberSession.sessionId)

  await database.$client`update memberships set access_expires_at = null where workspace_id = ${acme} and user_id = ${lee}`
  expect(await findLiveSessions(database, [[acme, guestSession.sessionId]])).toEqual([])
})

test("a chat an external guest forks starts outside the source's project, a member's fork stays in it", async () => {
  const forkAs = async (member: { workspaceId: string; userId: string }) => {
    const forked = `chat-${crypto.randomUUID()}`
    expect(
      await resultOf(member, 'conversation.forkChat', {
        workspaceId: acme,
        id: `message-${crypto.randomUUID()}`,
        chatId: forked,
        sourceChatId: 'chat-invoice-bug',
        keepsBranch: false,
      }),
    ).toEqual(succeeded)
    return (await database.$client`select project_id from chats where id = ${forked}`)[0]
  }
  expect(await forkAs(leeAsGuest)).toEqual({ project_id: null })
  expect(await forkAs({ workspaceId: acme, userId: bob })).toEqual({ project_id: 'project-billing' })
})

test("once a guest's access ends, a turn they started acts no more for them and the chats they own freeze, until their access is extended", async () => {
  const channel = await newChat({ type: 'channel', participants: [{ memberId: lee, roleId: 'prompter' }] })
  const guestsChat = await newChat({ ownerId: lee, participants: [{ memberId: bob, roleId: 'prompter' }] })
  await addLlmKey(bob, 'Mistral')
  const host = await fakeHost('Ended access host')
  const { token } = await runtimeTurn(host, lee)
  const call = async (name: string, input: object) => {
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
  const noLongerInWorkspace = { text: 'The member who prompted is no longer in this workspace', isError: true }
  const bobPosts = () => sendTo({ workspaceId: acme, userId: bob }, guestsChat, `message-${crypto.randomUUID()}`, 'Hi')

  await database.$client`
    update memberships set access_expires_at = now() - interval '1 second' where workspace_id = ${acme} and user_id = ${lee}`
  try {
    expect(await call('list_public_chats', {})).toEqual(noLongerInWorkspace)
    expect(await call('post_message', { chatId: channel, text: 'Still here' })).toEqual(noLongerInWorkspace)
    expect(await bobPosts()).toEqual(failedWith('This chat is frozen: its owner left the workspace'))
  } finally {
    await database.$client`update memberships set access_expires_at = null where workspace_id = ${acme} and user_id = ${lee}`
  }
  expect((await call('list_public_chats', {})).isError).toBe(false)
  expect(await bobPosts()).toEqual(succeeded)
})
