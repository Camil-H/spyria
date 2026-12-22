import { type ChatId, chatId, type MemberId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { startRuntimeChat } from '../domain/chat.ts'
import { requireRepositoryForMember } from '../domain/github.ts'
import { Name } from '../domain/name.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { id: string; sourceChatId: ChatId; name: string; ownerId: MemberId; workingBranch: string | null }

export const createChatFromChat = (
  { transactor }: Dependencies,
  { id, sourceChatId, name, ownerId, workingBranch }: Input,
) =>
  transactor.run(async (unitOfWork) => {
    const chat = startRuntimeChat(
      await unitOfWork.chats.get(sourceChatId),
      { id: chatId(id), name: Name(name), ownerId },
      workingBranch,
    )
    if (chat.repository)
      requireRepositoryForMember(
        await unitOfWork.workspaces.repositoryRestrictions(),
        await unitOfWork.memberships.get(ownerId),
        chat.repository,
      )
    await unitOfWork.chats.record({ type: 'chat.created', chat, actorId: ownerId })
    const projectId = await unitOfWork.chats.projectOf({ chatId: sourceChatId, memberId: ownerId })
    if (projectId) await unitOfWork.chats.file({ chatId: chat.id, memberId: ownerId, projectId })
  })
