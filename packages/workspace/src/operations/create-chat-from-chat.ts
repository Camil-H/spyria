import type { ChatId, MemberId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { type BranchChoice, startRuntimeChat } from '../domain/chat.ts'
import { requireOrdinaryChatId } from '../domain/direct-chat.ts'
import { requireRepositoryForMember } from '../domain/github.ts'
import { Name } from '../domain/name.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { id: string; sourceChatId: ChatId; name: string; ownerId: MemberId; branch: BranchChoice }

export const createChatFromChat = ({ transactor }: Dependencies, { id, sourceChatId, name, ownerId, branch }: Input) =>
  transactor.run(async (unitOfWork) => {
    const chat = startRuntimeChat(
      await unitOfWork.chats.get(sourceChatId),
      { id: requireOrdinaryChatId(id), name: Name(name), ownerId },
      branch,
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
