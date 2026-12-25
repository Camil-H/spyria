import type { ChatId, MemberId } from '@spyria/kernel'
import type { ConversationTransactor } from '../contracts/transactor.ts'
import { NotChatOwner } from '../domain/errors.ts'
import { loopOf, saveLoop } from './dev-loop-turns.ts'

export const switchContinueAfterMerge = (
  { transactor }: { transactor: ConversationTransactor },
  { chatId, memberId, isOn }: { chatId: ChatId; memberId: MemberId; isOn: boolean },
) =>
  transactor.run(async (unitOfWork) => {
    const { ownerId } = await unitOfWork.chats.get(chatId)
    if (ownerId !== memberId)
      throw new NotChatOwner(ownerId ? await unitOfWork.members.displayNameOf(ownerId) : 'the owner')
    const loop = loopOf(await unitOfWork.messages.devLoopCard(chatId))
    if (loop?.step.remaining && loop.step.continueAfterMerge !== isOn)
      await saveLoop(unitOfWork, loop, { ...loop.step, continueAfterMerge: isOn })
  })
