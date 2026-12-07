import { type ChatId, chatId, type MemberId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { movedChat, startRuntimeChat } from '../domain/chat.ts'
import { requireRepositoryForMember } from '../domain/github.ts'
import { organizesProjects } from '../domain/member.ts'
import { Name } from '../domain/name.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { id: string; sourceChatId: ChatId; name: string; ownerId: MemberId; keepsBranch: boolean }

export const createChatFromChat = (
  { transactor }: Dependencies,
  { id, sourceChatId, name, ownerId, keepsBranch }: Input,
) =>
  transactor.run(async (unitOfWork) => {
    const owner = await unitOfWork.memberships.get(ownerId)
    const started = startRuntimeChat(
      await unitOfWork.chats.get(sourceChatId),
      { id: chatId(id), name: Name(name), ownerId },
      keepsBranch,
    )
    const chat = organizesProjects(owner) ? started : movedChat(started, null)
    if (chat.repository)
      requireRepositoryForMember(await unitOfWork.workspaces.repositoryRestrictions(), owner, chat.repository)
    await unitOfWork.chats.record({ type: 'chat.created', chat, actorId: ownerId })
  })
