import { expect, test } from 'bun:test'
import { acme, alice, bob, createMockSnapshot, lee, type Snapshot } from '@spyria/db'
import { chatId, directChatIdOfPair, type MemberId, projectId } from '@spyria/kernel'
import { withChat } from '../domain/testing.ts'
import { getSidebar } from './get-sidebar.ts'

const sidebarChatsOf = (viewerId: MemberId, snapshot = createMockSnapshot()) => {
  const sidebar = getSidebar(acme, viewerId)(snapshot)
  return [...sidebar.projects.flatMap((project) => project.chats), ...sidebar.looseChats].map(
    ({ name, canAdmin, canLeave }) => ({ name, canAdmin, canLeave }),
  )
}

test.each([
  [
    'Alice',
    alice,
    [
      { name: 'Welcome', canAdmin: true, canLeave: false },
      { name: 'Setup helper', canAdmin: false, canLeave: true },
      { name: 'Invoice bug', canAdmin: true, canLeave: false },
      { name: 'Standup', canAdmin: false, canLeave: true },
      { name: 'Research', canAdmin: true, canLeave: false },
    ],
  ],
  [
    'Bob',
    bob,
    [
      { name: 'Invoice bug', canAdmin: false, canLeave: true },
      { name: 'Welcome', canAdmin: false, canLeave: true },
      { name: 'Setup helper', canAdmin: true, canLeave: false },
      { name: 'Standup', canAdmin: true, canLeave: false },
    ],
  ],
  ['Lee', lee, [{ name: 'Invoice bug', canAdmin: false, canLeave: true }]],
])('the sidebar lists only the chats %s is a participant of', (_, viewerId, chats) => {
  expect(sidebarChatsOf(viewerId)).toEqual(chats)
})

test.each([
  [
    'Alice',
    alice,
    [
      { name: 'Onboarding', chats: ['Welcome', 'Setup helper'] },
      { name: 'Billing', chats: ['Invoice bug'] },
    ],
    ['Standup', 'Research'],
  ],
  ['Bob', bob, [{ name: 'Support', chats: ['Invoice bug'] }], ['Welcome', 'Setup helper', 'Standup']],
  ['Lee', lee, [], ['Invoice bug']],
])('%s sees only their own projects, each with the chats they filed in it', (_, viewerId, projects, looseChats) => {
  const sidebar = getSidebar(acme, viewerId)(createMockSnapshot())
  expect(sidebar.projects.map(({ name, chats }) => ({ name, chats: chats.map((chat) => chat.name) }))).toEqual(projects)
  expect(sidebar.looseChats.map(({ name }) => name)).toEqual(looseChats)
})

test('a public channel joins the sidebar when the member becomes a participant, a private one too', () => {
  const lounge = (participantIds: MemberId[]) =>
    withChat(withChat(createMockSnapshot(), { name: 'Lounge', visibility: 'public', participantIds }), {
      name: 'Backroom',
      visibility: 'private',
      participantIds,
    })
  expect(sidebarChatsOf(lee, lounge([])).map(({ name }) => name)).toEqual(['Invoice bug'])
  expect(sidebarChatsOf(lee, lounge([lee])).map(({ name }) => name)).toEqual(['Invoice bug', 'Lounge', 'Backroom'])
})

test("the sidebar follows the viewer's own order, with the chats they never placed after it in creation order", () => {
  const withLounges = ['Lounge', 'Backroom', 'Annex'].reduce(
    (snapshot, name) => withChat(snapshot, { name, visibility: 'private', participantIds: [lee] }),
    createMockSnapshot(),
  )
  const placedByLee = {
    ...withLounges,
    chatMembers: withLounges.chatMembers.map((row) =>
      row.memberId === lee && row.chatId === chatId('chat-annex') ? { ...row, sidebarPosition: 0 } : row,
    ),
  }
  const looseChatNamesOf = (viewerId: MemberId) =>
    getSidebar(acme, viewerId)(placedByLee).looseChats.map(({ name }) => name)
  expect(looseChatNamesOf(lee)).toEqual(['Annex', 'Invoice bug', 'Lounge', 'Backroom'])
  expect(looseChatNamesOf(bob)).toEqual(['Welcome', 'Setup helper', 'Standup', 'Lounge', 'Backroom', 'Annex'])
})

const directChatId = directChatIdOfPair(alice, bob)
const withDirectChat = (snapshot: Snapshot) => {
  const namedChatId = chatId('chat-direct message')
  const withNamedChat = withChat(snapshot, { name: 'Direct message', visibility: 'direct', participantIds: [alice] })
  return {
    ...withNamedChat,
    chats: withNamedChat.chats.map((chat) => (chat.id === namedChatId ? { ...chat, id: directChatId } : chat)),
    chatMembers: withNamedChat.chatMembers.map((row) =>
      row.chatId === namedChatId ? { ...row, chatId: directChatId } : row,
    ),
  }
}

test('a direct message shows in the sidebar of its two members under the name of the other one, even once that one left it, and under its own name to whoever cannot see that one', () => {
  const opened = withDirectChat(createMockSnapshot())
  const afterAliceLeft = {
    ...opened,
    chatMembers: opened.chatMembers.filter(({ chatId, memberId }) => chatId !== directChatId || memberId !== alice),
  }
  const directChatOf = (viewerId: MemberId, snapshot: Snapshot = opened) =>
    getSidebar(acme, viewerId)(snapshot).directChats[0]?.name
  expect(directChatOf(alice)).toBe('Bob')
  expect(directChatOf(bob)).toBe('Alice')
  expect(directChatOf(bob, afterAliceLeft)).toBe('Alice')
  const withAliceOutOfSight = {
    ...afterAliceLeft,
    memberships: afterAliceLeft.memberships.filter(({ memberId }) => memberId !== alice),
  }
  expect(directChatOf(bob, withAliceOutOfSight)).toBe('Direct message')
  expect(directChatOf(lee)).toBeUndefined()
})

test('direct messages gather under DM, out of every project and of the loose chats, and DM is empty without one', () => {
  const opened = withDirectChat(createMockSnapshot())
  const filedByAlice = {
    ...opened,
    chatMembers: opened.chatMembers.map((row) =>
      row.chatId === directChatId && row.memberId === alice
        ? { ...row, projectId: projectId('project-onboarding') }
        : row,
    ),
  }
  const sidebarOf = (viewerId: MemberId) => getSidebar(acme, viewerId)(filedByAlice)
  const chatIdsOutsideDm = (viewerId: MemberId) =>
    [...sidebarOf(viewerId).projects.flatMap((project) => project.chats), ...sidebarOf(viewerId).looseChats].map(
      ({ id }) => id,
    )
  expect(sidebarOf(alice).directChats.map(({ name }) => name)).toEqual(['Bob'])
  expect(sidebarOf(bob).directChats.map(({ name }) => name)).toEqual(['Alice'])
  expect(chatIdsOutsideDm(alice)).not.toContain(directChatId)
  expect(chatIdsOutsideDm(bob)).not.toContain(directChatId)
  expect(getSidebar(acme, alice)(createMockSnapshot()).directChats).toEqual([])
})
