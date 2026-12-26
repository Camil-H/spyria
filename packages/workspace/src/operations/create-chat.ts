import { type ChatVisibility, type MemberId, type ProjectId, visibilityOf, type WorkspaceId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { type Chat, devChat, visibleChat } from '../domain/chat.ts'
import { requireOrdinaryChatId } from '../domain/direct-chat.ts'
import { requireRepositoryForMember } from '../domain/github.ts'
import type { Name } from '../domain/name.ts'
import { ownedProject } from '../domain/project.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = {
  id: string
  workspaceId: WorkspaceId
  ownerId: MemberId
  type: Chat['type']
  visibility?: ChatVisibility
  name: Name
  projectId: ProjectId | null
  repository?: Readonly<{ fullName: string; baseBranch: string }>
}

export const createChat = (
  { transactor }: Dependencies,
  { id, workspaceId, ownerId, type, visibility, name, projectId, repository }: Input,
) =>
  transactor.run(async (unitOfWork) => {
    if (repository)
      requireRepositoryForMember(
        await unitOfWork.workspaces.repositoryRestrictions(),
        await unitOfWork.memberships.get(ownerId),
        repository.fullName,
      )
    const newChat: Chat = {
      id: requireOrdinaryChatId(id),
      workspaceId,
      type,
      visibility: visibilityOf(type),
      name,
      ownerId,
      archived: false,
      model: null,
      reasoningEffort: null,
      mode: null,
      gitBranch: null,
      repository: null,
      baseBranch: null,
      startBranch: null,
      originChatId: null,
    }
    const project = projectId && ownedProject(await unitOfWork.projects.get(projectId), ownerId)
    const chat = visibility ? visibleChat(newChat, visibility) : newChat
    await unitOfWork.chats.record({
      type: 'chat.created',
      chat: repository ? devChat(chat, repository.fullName, repository.baseBranch) : chat,
      actorId: ownerId,
    })
    if (project) await unitOfWork.chats.file({ chatId: chat.id, memberId: ownerId, projectId: project.id })
  })
