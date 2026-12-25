import { isOnBranch, isOpenPullRequest, type PullRequestStep } from './pull-requests.ts'

const maximumSlugLength = 40

export const startedBranchOf = (name: string, chatId: string) => {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{Mark}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, maximumSlugLength)
    .replace(/^-+|-+$/g, '')
  return slug ? `spyria/${slug}-${chatId.replace(/-/g, '').slice(0, 6)}` : undefined
}

export const startBranchRefusalOf = (
  pullRequest: PullRequestStep | undefined,
  workingBranch: string | null,
  ownerName: string,
  isOwnersTurn: boolean,
) => {
  if (!isOwnersTurn) return `Only ${ownerName}'s prompts start a new branch in this chat`
  if (pullRequest && isOnBranch(pullRequest, workingBranch) && isOpenPullRequest(pullRequest))
    return `Pull request #${pullRequest.number} is still open: start a new branch once it is merged or closed`
  return undefined
}

export const startedBranchTextOf = (branch: string, baseBranch: string, head: string) =>
  `Started ${branch} from ${baseBranch} at ${head.slice(0, 7)}: commit there, then call finish_work or open_pull_request`
