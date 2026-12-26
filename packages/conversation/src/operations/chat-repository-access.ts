import { type ChatId, can, type MemberId, RepositoryNotAllowed } from '@spyria/kernel'
import type { UnitOfWork } from '../contracts/transactor.ts'

type Reader = Pick<UnitOfWork, 'chats' | 'members'>

const forbiddenRepositoryOf = async ({ chats, members }: Reader, chatId: ChatId, memberId: MemberId) => {
  const { repository } = await chats.get(chatId)
  return repository !== null && !(await members.mayUseRepository(memberId, repository)) ? repository : null
}

export const mayUseChatRepository = async (unitOfWork: Reader, chatId: ChatId, memberId: MemberId) =>
  (await forbiddenRepositoryOf(unitOfWork, chatId, memberId)) === null

export const requireChatRepository = async (unitOfWork: Reader, chatId: ChatId, memberId: MemberId) => {
  const forbidden = await forbiddenRepositoryOf(unitOfWork, chatId, memberId)
  if (forbidden !== null) throw new RepositoryNotAllowed(forbidden)
}

export const mayPrompt = async (unitOfWork: Reader, chatId: ChatId, memberId: MemberId) =>
  can(await unitOfWork.chats.permissions(chatId, memberId), 'chat.post') &&
  (await mayUseChatRepository(unitOfWork, chatId, memberId))
