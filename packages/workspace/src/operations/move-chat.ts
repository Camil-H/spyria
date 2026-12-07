import { type ChatId, type MemberId, type ProjectId, requireChatPermission } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { movedChat } from '../domain/chat.ts'
import { requireProjectOrganizer } from '../domain/member.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { chatId: ChatId; projectId: ProjectId | null; actorId: MemberId }

export const moveChat = ({ transactor }: Dependencies, { chatId, projectId, actorId }: Input) =>
  transactor.run(async (unitOfWork) => {
    const chat = await unitOfWork.chats.get(chatId)
    await requireChatPermission(unitOfWork.chats, chatId, actorId, 'chat.admin')
    if (projectId) requireProjectOrganizer(await unitOfWork.memberships.get(actorId), actorId)
    const project = projectId ? await unitOfWork.projects.get(projectId) : null
    await unitOfWork.chats.record({ type: 'chat.moved', chat: movedChat(chat, project), actorId })
  })
