import { type MemberId, requireChatPermission } from '@spyria/kernel'
import type { AgentChat } from '../contracts/agent.ts'
import { PullRequestNotInChat } from '../domain/errors.ts'
import { pullRequestCommitsReadingOf } from '../domain/pull-requests.ts'
import type { AgentDependencies } from './agent-turn.ts'

type Dependencies = Pick<AgentDependencies, 'transactor' | 'checkouts'>
type Input = { chat: AgentChat; memberId: MemberId; number: number }

export const readPullRequestCommits = async ({ transactor, checkouts }: Dependencies, input: Input) => {
  const { chat, memberId, number } = input
  const isInChat = await transactor.run(async ({ chats, messages }) => {
    await requireChatPermission(chats, chat.chatId, memberId, 'chat.read')
    return messages.hasPullRequestCard(chat.chatId, number)
  })
  if (!isInChat || !checkouts) throw new PullRequestNotInChat(number)
  const { commits, diffs, total } = await checkouts.pullRequestCommitsOf(chat, number)
  return pullRequestCommitsReadingOf(commits, diffs, total)
}
