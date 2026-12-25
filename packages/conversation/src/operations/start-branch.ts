import { agentActor, DomainError, type MemberId, requireChatPermission } from '@spyria/kernel'
import type { AgentChat } from '../contracts/agent.ts'
import { startBranchRefusalOf, startedBranchOf, startedBranchTextOf } from '../domain/branches.ts'
import { asleepRefusal } from '../domain/git-actions.ts'
import { agentWorkspacePathOf, runtimeHeadsOf } from '../domain/workspace-reads.ts'
import type { AgentDependencies } from './agent-turn.ts'
import { githubRefusalOf } from './github-access.ts'
import type { Publication } from './publish-branch.ts'

type Dependencies = Pick<AgentDependencies, 'transactor' | 'runtimes' | 'agentClient' | 'checkouts'>
type Input = { chat: AgentChat; memberId: MemberId; name: string }

const refused = (text: string): Publication => ({ isRefused: true, text })

const startingChatOf = ({ transactor }: Pick<Dependencies, 'transactor'>, { chat, memberId }: Input) =>
  transactor.run(async (unitOfWork) => {
    const { chats, members, messages } = unitOfWork
    await requireChatPermission(chats, chat.chatId, memberId, 'chat.read')
    const stored = await chats.get(chat.chatId)
    const card = await messages.pullRequestCard(chat.chatId)
    const isOwnersTurn = stored.ownerId === memberId && !stored.isOwnerRemoved
    const ownerName = stored.ownerId ? await members.displayNameOf(stored.ownerId) : 'the owner'
    return {
      baseBranch: stored.baseBranch,
      refusal:
        (isOwnersTurn ? await githubRefusalOf(unitOfWork, chat.chatId, memberId, 'start_branch') : undefined) ??
        startBranchRefusalOf(
          card?.step?.type === 'pull_request' ? card.step : undefined,
          stored.gitBranch,
          ownerName,
          isOwnersTurn,
        ),
    }
  })

export const startBranch = async (dependencies: Dependencies, input: Input): Promise<Publication> => {
  const { transactor, runtimes, agentClient, checkouts } = dependencies
  const { chat, memberId, name } = input
  const { baseBranch, refusal } = await startingChatOf(dependencies, input)
  if (!baseBranch || !checkouts) return refused('This chat has no repository')
  if (refusal) return refused(refusal)
  const branch = startedBranchOf(name, chat.chatId)
  if (!branch) return refused('Name the work of the new branch with letters or digits')
  const endpoint = await runtimes.endpointOf(chat)
  if (!endpoint) return refused(asleepRefusal)
  try {
    const status = await agentClient.readWorkspace(endpoint, agentWorkspacePathOf('status', '', baseBranch))
    const bundled = await checkouts.fetchBundle(chat, null, runtimeHeadsOf(status))
    if ('failure' in bundled) return refused(bundled.failure)
    const started = await agentClient.actOnWorkspace(endpoint, 'branch', { ...bundled, base: baseBranch, branch })
    if ('failure' in started) return refused(String(started.failure))
    await transactor.run(({ chats }) =>
      chats.startBranch({
        chatId: chat.chatId,
        actor: agentActor(chat.chatId, memberId),
        branch,
        baseBranch,
        head: bundled.head,
      }),
    )
    return { isRefused: false, text: startedBranchTextOf(branch, baseBranch, bundled.head) }
  } catch (error) {
    if (error instanceof DomainError) return refused(error.message)
    throw error
  }
}
