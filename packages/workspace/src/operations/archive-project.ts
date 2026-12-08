import { type MemberId, type ProjectId, requireChatPermission } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { archivedProject, type ChatsPolicy, ownedProject } from '../domain/project.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { projectId: ProjectId; chatsPolicy: ChatsPolicy; actorId: MemberId }

export const archiveProject = ({ transactor }: Dependencies, { projectId, chatsPolicy, actorId }: Input) =>
  transactor.run(async (unitOfWork) => {
    const project = ownedProject(await unitOfWork.projects.get(projectId), actorId)
    const chats = await unitOfWork.chats.listByProject(projectId)
    const archived = archivedProject(project, chats, chatsPolicy)
    for (const chat of archived.archivedChats)
      await requireChatPermission(unitOfWork.chats, chat.id, actorId, 'chat.admin')
    for (const chat of chats) await unitOfWork.chats.file({ chatId: chat.id, memberId: actorId, projectId: null })
    await unitOfWork.projects.save(archived.project)
    for (const chat of archived.archivedChats) {
      await unitOfWork.chats.record({ type: 'chat.archived', chat, actorId })
      await unitOfWork.chatRuntimes.remove(chat.id)
    }
  })
