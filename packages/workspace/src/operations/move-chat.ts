import type { ChatId, MemberId, ProjectId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { requireFileableIn } from '../domain/direct-chat.ts'
import { ownedProject } from '../domain/project.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { chatId: ChatId; projectId: ProjectId | null; actorId: MemberId }

export const moveChat = ({ transactor }: Dependencies, { chatId, projectId, actorId }: Input) =>
  transactor.run(async (unitOfWork) => {
    const project = projectId && ownedProject(await unitOfWork.projects.get(projectId), actorId)
    await unitOfWork.chats.file({ chatId, memberId: actorId, projectId: project ? project.id : null })
    requireFileableIn(await unitOfWork.chats.find(chatId), projectId)
  })
