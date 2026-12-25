import { agentActor, DomainError, type MemberId, requireChatPermission } from '@spyria/kernel'
import type { AgentChat, RepositoryCheckouts, RepositoryRead } from '../contracts/agent.ts'
import { asleepRefusal } from '../domain/git-actions.ts'
import {
  checkRunsTextOf,
  type GitHubToolCall,
  githubToolCallOf,
  issuesTextOf,
  issueTextOf,
  repositoryNotAllowedRefusalOf,
  reviewThreadsTextOf,
} from '../domain/github-tools.ts'
import { isOpenPullRequest } from '../domain/pull-requests.ts'
import { agentWorkspacePathOf, runtimeHeadsOf } from '../domain/workspace-reads.ts'
import type { AgentDependencies } from './agent-turn.ts'
import { githubRefusalOf } from './github-access.ts'
import { type Publication, publishBranch, updatePullRequest } from './publish-branch.ts'
import { startBranch } from './start-branch.ts'

type Dependencies = Pick<AgentDependencies, 'transactor' | 'runtimes' | 'agentClient' | 'checkouts'>
type RepositoryDependencies = Omit<Dependencies, 'checkouts'> & { checkouts: RepositoryCheckouts }
type RepositoryChat = { chat: AgentChat; baseBranch: string; pullRequestNumber: number | null }
type Input = { chat: AgentChat; memberId: MemberId; name: string; input: unknown }

const refused = (text: string): Publication => ({ isRefused: true, text })
const answered = (text: string): Publication => ({ isRefused: false, text })

const fetchBranch = async (
  { runtimes, agentClient, checkouts }: RepositoryDependencies,
  { chat, baseBranch }: RepositoryChat,
  branch: string,
) => {
  const endpoint = await runtimes.endpointOf(chat)
  if (!endpoint) return refused(asleepRefusal)
  const status = await agentClient.readWorkspace(endpoint, agentWorkspacePathOf('status', '', baseBranch))
  const bundled = await checkouts.fetchBundle(chat, branch, runtimeHeadsOf(status))
  if ('failure' in bundled) return refused(bundled.failure)
  const fetched = await agentClient.actOnWorkspace(endpoint, 'fetch', { branch, ...bundled })
  if ('failure' in fetched) return refused(String(fetched.failure))
  return answered(`Fetched ${branch} at ${bundled.head.slice(0, 7)} into origin/${branch}`)
}

const readRepository = async (
  { runtimes, agentClient, checkouts }: RepositoryDependencies,
  { chat }: RepositoryChat,
  read: RepositoryRead,
) => {
  const endpoint = await runtimes.endpointOf(chat)
  if (!endpoint) return refused(asleepRefusal)
  const archived = await checkouts.repositoryArchiveOf(chat, read)
  if ('failure' in archived) return refused(archived.failure)
  const copied = await agentClient.actOnWorkspace(endpoint, 'repository', {
    repository: read.repository,
    path: read.path,
    archive: archived.archive,
  })
  if ('failure' in copied) return refused(String(copied.failure))
  const copiedPath = read.path ? `${read.path} of ${read.repository}` : read.repository
  return answered(
    `Copied ${copiedPath} at ${archived.branch} (${archived.head.slice(0, 7)}) into ${String(copied.directory)}, without its history`,
  )
}

const readPullRequest = async (
  { checkouts }: RepositoryDependencies,
  { chat, pullRequestNumber }: RepositoryChat,
  { tool, number }: Extract<GitHubToolCall, { tool: 'read_review_threads' | 'read_checks' }>,
) => {
  const read = number ?? pullRequestNumber
  if (read === null) return refused('This chat has no open pull request: give the number of the one to read')
  if (tool === 'read_checks') return answered(checkRunsTextOf(read, await checkouts.checkRunsOf(chat, read)))
  return answered(reviewThreadsTextOf(read, await checkouts.reviewThreadsOf(chat, read)))
}

const repositoryTool = (
  dependencies: RepositoryDependencies,
  repositoryChat: RepositoryChat,
  call: Exclude<GitHubToolCall, { tool: 'publish' | 'update_pull_request' | 'start_branch' }>,
) => {
  const { checkouts } = dependencies
  const { chat } = repositoryChat
  if (call.tool === 'fetch_branch') return fetchBranch(dependencies, repositoryChat, call.branch)
  if (call.tool === 'read_repository') return readRepository(dependencies, repositoryChat, call)
  if (call.tool === 'read_review_threads' || call.tool === 'read_checks')
    return readPullRequest(dependencies, repositoryChat, call)
  if (call.tool === 'list_issues') return checkouts.issuesOf(chat, call.filter).then(issuesTextOf).then(answered)
  return checkouts.issueOf(chat, call.number).then(issueTextOf).then(answered)
}

export const callGitHubTool = async (dependencies: Dependencies, { chat, memberId, name, input }: Input) => {
  const call = githubToolCallOf(name, input)
  if ('refusal' in call) return refused(call.refusal)
  if (call.tool === 'publish')
    return publishBranch(dependencies, {
      chat,
      actor: agentActor(chat.chatId, memberId),
      action: call.action,
      draft: call.draft,
    })
  if (call.tool === 'start_branch') return startBranch(dependencies, { chat, memberId, name: call.name })
  if (call.tool === 'update_pull_request')
    return updatePullRequest(dependencies, { chat, actor: agentActor(chat.chatId, memberId), change: call.change })
  const { transactor, checkouts } = dependencies
  const { baseBranch, pullRequestNumber, refusal } = await transactor.run(async (unitOfWork) => {
    const { chats, messages, members } = unitOfWork
    await requireChatPermission(chats, chat.chatId, memberId, 'chat.read')
    const card = await messages.pullRequestCard(chat.chatId)
    return {
      baseBranch: (await chats.get(chat.chatId)).baseBranch,
      pullRequestNumber: card?.step?.type === 'pull_request' && isOpenPullRequest(card.step) ? card.step.number : null,
      refusal:
        (await githubRefusalOf(unitOfWork, chat.chatId, memberId, name)) ??
        (call.tool === 'read_repository' && !(await members.mayUseRepository(memberId, call.repository))
          ? repositoryNotAllowedRefusalOf(call.repository)
          : undefined),
    }
  })
  if (!baseBranch || !checkouts) return refused('This chat has no repository')
  if (refusal) return refused(refusal)
  return repositoryTool({ ...dependencies, checkouts }, { chat, baseBranch, pullRequestNumber }, call).catch(
    (error: unknown) => {
      if (error instanceof DomainError) return refused(error.message)
      throw error
    },
  )
}
