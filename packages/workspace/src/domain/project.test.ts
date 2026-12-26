import { expect, test } from 'bun:test'
import { chatId, memberId } from '@spyria/kernel'
import { archivedChat } from './chat.ts'
import { ProjectNotFound } from './errors.ts'
import { archivedProject, ownedProject } from './project.ts'
import { chatInAcme, projectInAcme } from './testing.ts'

test("ownedProject accepts the owner's project and refuses another member's or an archived one as not found", () => {
  expect(ownedProject(projectInAcme, projectInAcme.ownerId)).toBe(projectInAcme)
  expect(() => ownedProject(projectInAcme, memberId('bob'))).toThrow(ProjectNotFound)
  expect(() => ownedProject({ ...projectInAcme, archived: true }, projectInAcme.ownerId)).toThrow(ProjectNotFound)
})

test.each([
  ['archive', 'archives the chats', [archivedChat(chatInAcme)]],
  ['release', 'archives no chat', []],
] as const)('archivedProject with the %s policy %s', (chatsPolicy, _, archivedChats) => {
  const result = archivedProject(projectInAcme, [chatInAcme], chatsPolicy)
  expect(result.project.archived).toBe(true)
  expect(result.archivedChats).toEqual([...archivedChats])
})

test('archivedProject leaves already archived chats alone', () => {
  const archived = archivedChat({ ...chatInAcme, id: chatId('archived') })
  expect(archivedProject(projectInAcme, [chatInAcme, archived], 'archive').archivedChats).toEqual([
    archivedChat(chatInAcme),
  ])
})

test('archivedProject with the archive policy leaves a direct message open, only taken out of the project', () => {
  const directChat = { ...chatInAcme, visibility: 'direct' as const }
  expect(archivedProject(projectInAcme, [chatInAcme, directChat], 'archive').archivedChats).toEqual([
    archivedChat(chatInAcme),
  ])
})
