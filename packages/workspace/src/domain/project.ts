import { isDirectChat, type MemberId, type ProjectId, type WorkspaceId } from '@spyria/kernel'
import { archivedChat, type Chat } from './chat.ts'
import { ProjectNotFound } from './errors.ts'
import type { Name } from './name.ts'

export type Project = Readonly<{
  id: ProjectId
  workspaceId: WorkspaceId
  ownerId: MemberId
  name: Name
  archived: boolean
}>

export type ChatsPolicy = 'archive' | 'release'

export const ownedProject = (project: Project, memberId: MemberId): Project => {
  if (project.ownerId !== memberId || project.archived) throw new ProjectNotFound(project.id)
  return project
}

export const renamedProject = (project: Project, name: Name): Project => ({ ...project, name })

export const archivedProject = (project: Project, chats: readonly Chat[], chatsPolicy: ChatsPolicy) => ({
  project: { ...project, archived: true },
  archivedChats:
    chatsPolicy === 'archive' ? chats.filter((chat) => !chat.archived && !isDirectChat(chat)).map(archivedChat) : [],
})
