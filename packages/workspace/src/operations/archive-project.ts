import { type MemberId, type ProjectId, requireChatPermission } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { requireProjectOrganizer } from '../domain/member.ts'
import { archivedProject, type ChatsPolicy } from '../domain/project.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { projectId: ProjectId; chatsPolicy: ChatsPolicy; actorId: MemberId }

export const archiveProject = ({ transactor }: Dependencies, { projectId, chatsPolicy, actorId }: Input) =>
  transactor.run(async (unitOfWork) => {
    requireProjectOrganizer(await unitOfWork.memberships.get(actorId), actorId)
    const project = await unitOfWork.projects.get(projectId)
    const chats = await unitOfWork.chats.listByProject(projectId)
    const archived = archivedProject(project, chats, chatsPolicy)
    if (chatsPolicy === 'archive')
      for (const chat of archived.chats) await requireChatPermission(unitOfWork.chats, chat.id, actorId, 'chat.admin')
    await unitOfWork.projects.save(archived.project)
    const type = chatsPolicy === 'archive' ? 'chat.archived' : 'chat.moved'
    for (const chat of archived.chats) {
      await unitOfWork.chats.record({ type, chat, actorId })
      if (chatsPolicy === 'archive') await unitOfWork.chatRuntimes.remove(chat.id)
    }
  })
