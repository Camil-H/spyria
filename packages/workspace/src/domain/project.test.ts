import { expect, test } from 'bun:test'
import { chatId, memberId } from '@spyria/kernel'
import { archivedChat } from './chat.ts'
import { ProjectNotFound } from './errors.ts'
import { archivedProject, ownedProject } from './project.ts'
import { acme, chatInAcme, projectIn } from './testing.ts'

test("ownedProject accepts the owner's project and refuses another member's or an archived one as not found", () => {
  const project = projectIn(acme)
  expect(ownedProject(project, project.ownerId)).toBe(project)
  expect(() => ownedProject(project, memberId('bob'))).toThrow(ProjectNotFound)
  expect(() => ownedProject({ ...project, archived: true }, project.ownerId)).toThrow(ProjectNotFound)
})

test('archivedProject with the archive policy archives the chats', () => {
  const result = archivedProject(projectIn(acme), [chatInAcme], 'archive')
  expect(result.project.archived).toBe(true)
  expect(result.archivedChats).toEqual([archivedChat(chatInAcme)])
})

test('archivedProject with the release policy archives no chat', () => {
  const result = archivedProject(projectIn(acme), [chatInAcme], 'release')
  expect(result.project.archived).toBe(true)
  expect(result.archivedChats).toEqual([])
})

test('archivedProject leaves already archived chats alone', () => {
  const archived = archivedChat({ ...chatInAcme, id: chatId('archived') })
  expect(archivedProject(projectIn(acme), [chatInAcme, archived], 'archive').archivedChats).toEqual([
    archivedChat(chatInAcme),
  ])
})

test('archivedProject with the archive policy leaves a direct message open, only taken out of the project', () => {
  const directChat = { ...chatInAcme, visibility: 'direct' as const }
  expect(archivedProject(projectIn(acme), [chatInAcme, directChat], 'archive').archivedChats).toEqual([
    archivedChat(chatInAcme),
  ])
})
