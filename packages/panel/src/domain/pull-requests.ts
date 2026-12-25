type CheckState = 'pending' | 'passing' | 'failing'
export type BranchPullRequest = Readonly<{
  number: number
  title: string
  url: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  checks: Readonly<Record<string, CheckState>>
  headBranch?: string
}>

export const pullRequestStateLabels: Record<BranchPullRequest['state'], string> = {
  open: 'Open',
  draft: 'Draft',
  merged: 'Merged',
  closed: 'Closed',
}

const isPullRequest = (step: unknown): step is BranchPullRequest & { type: 'pull_request' } =>
  (step as { type?: unknown } | null)?.type === 'pull_request'

const closedStates: readonly BranchPullRequest['state'][] = ['merged', 'closed']

const isOnBranch = ({ headBranch, state }: BranchPullRequest, workingBranch: string | null) =>
  headBranch === undefined ? !closedStates.includes(state) : headBranch === workingBranch

export const branchPullRequestsOf = (stepsNewestFirst: readonly unknown[], workingBranch: string | null) => {
  const pullRequests = stepsNewestFirst.filter(isPullRequest)
  const current = pullRequests.find((pullRequest) => isOnBranch(pullRequest, workingBranch))
  return { current, earlier: pullRequests.filter((pullRequest) => pullRequest !== current) }
}

export const checksLabelOf = ({ checks }: Pick<BranchPullRequest, 'checks'>) => {
  const states = Object.values(checks)
  if (states.length === 0) return undefined
  if (states.includes('failing')) return 'Checks failing'
  return states.includes('pending') ? 'Checks running' : 'Checks passing'
}
