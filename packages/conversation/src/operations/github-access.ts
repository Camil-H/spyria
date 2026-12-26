import {
  type ChatId,
  can,
  githubToolApprovalOf,
  githubToolsOf,
  isReadOnlyGitHubTool,
  type MemberId,
  toolApprovals,
} from '@spyria/kernel'
import type { AgentChat } from '../contracts/agent.ts'
import type { ConversationTransactor, UnitOfWork } from '../contracts/transactor.ts'
import { ChatFrozen } from '../domain/errors.ts'
import { repositoryNotAllowedRefusalOf } from '../domain/github-tools.ts'
import { isFrozen } from '../domain/message.ts'
import { cannotPostRefusalOf, githubAccessRefusalOf } from '../domain/pull-requests.ts'
import { mayPrompt } from './chat-repository-access.ts'

type Dependencies = { transactor: ConversationTransactor }

const githubAccessInChatOf = async (
  unitOfWork: Pick<UnitOfWork, 'chats' | 'toolCalls' | 'members'>,
  chatId: ChatId,
  memberId: MemberId,
) => {
  const chat = await unitOfWork.chats.get(chatId)
  const mayUse = chat.baseBranch !== null && !isFrozen(chat) && (await mayPrompt(unitOfWork, chatId, memberId))
  const { holder, accessRows, approvals } = await unitOfWork.toolCalls.githubAccessOf(memberId)
  return { tools: mayUse && holder ? githubToolsOf(accessRows, holder) : [], approvals }
}

const githubToolsInChatOf = async (
  unitOfWork: Pick<UnitOfWork, 'chats' | 'toolCalls' | 'members'>,
  chatId: ChatId,
  memberId: MemberId,
) => (await githubAccessInChatOf(unitOfWork, chatId, memberId)).tools

export const readGitHubToolsInChat = (
  { transactor }: Dependencies,
  { chat, memberId }: { chat: AgentChat; memberId: MemberId },
) => transactor.run((unitOfWork) => githubToolsInChatOf(unitOfWork, chat.chatId, memberId))

export const githubToolPolicy = (
  { transactor }: Dependencies,
  { chat, memberId, toolName }: { chat: AgentChat; memberId: MemberId; toolName: string },
) =>
  transactor.run(async (unitOfWork) => {
    const { tools, approvals } = await githubAccessInChatOf(unitOfWork, chat.chatId, memberId)
    return {
      access: tools.includes(toolName) ? ('allowed' as const) : ('not_granted' as const),
      readOnly: isReadOnlyGitHubTool(toolName),
      approval: githubToolApprovalOf(toolName, approvals) ?? toolApprovals.never,
      answerer: 'prompter' as const,
    }
  })

export const githubRefusalOf = async (
  unitOfWork: Pick<UnitOfWork, 'chats' | 'toolCalls' | 'members'>,
  chatId: ChatId,
  memberId: MemberId,
  tool: string,
) => {
  const memberName = await unitOfWork.members.displayNameOf(memberId)
  const chat = await unitOfWork.chats.get(chatId)
  if (isFrozen(chat)) return new ChatFrozen().message
  if (!can(await unitOfWork.chats.permissions(chatId, memberId), 'chat.post')) return cannotPostRefusalOf(memberName)
  if (chat.repository !== null && !(await unitOfWork.members.mayUseRepository(memberId, chat.repository)))
    return repositoryNotAllowedRefusalOf(chat.repository)
  if ((await githubToolsInChatOf(unitOfWork, chatId, memberId)).includes(tool)) return undefined
  return githubAccessRefusalOf(memberName, tool)
}
