import { githubServerName } from '@spyria/kernel'
import { toolNotGrantedOf } from './tool-calls.ts'

export type CheckState = 'pending' | 'passing' | 'failing'
export type ReviewComment = {
  id: number
  path: string
  line: number | null
  author: string
  body: string
  isResolved: boolean
}
export type PullRequestStep = {
  type: 'pull_request'
  repository: string
  number: number
  url: string
  title: string
  state: 'open' | 'draft' | 'merged' | 'closed'
  headSha: string
  commits: number
  checks: Record<string, CheckState>
  review: 'approved' | 'changes_requested' | 'commented' | null
  comments: ReviewComment[]
  changes?: { files: number; additions: number; deletions: number }
  updatedAt?: string
  headBranch?: string
}
export type PullRequestDraft = { title: string; body: string }

const closedStates: PullRequestStep['state'][] = ['merged', 'closed']
export const isOpenPullRequest = (step: PullRequestStep) => !closedStates.includes(step.state)
export const isOnBranch = (step: PullRequestStep, branch: string | null) =>
  step.headBranch === undefined ? isOpenPullRequest(step) : step.headBranch === branch
export type PublishAction = 'push' | 'pull_request'

export const noPublisher = 'Pushing needs the GitHub account of a member'
export const githubConnectionNoticeOf = (memberName: string) => `${memberName} needs to connect GitHub`
export const cannotPostRefusalOf = (memberName: string) => `${memberName} cannot post in this chat`
export const githubAccessRefusalOf = (memberName: string, tool: string) =>
  toolNotGrantedOf({ memberName, server: githubServerName, tool })
export const publishToolOf = (action: PublishAction) => (action === 'push' ? 'push_branch' : 'open_pull_request')

const passingConclusions = ['success', 'neutral', 'skipped']
export const checkStateOf = (isCompleted: boolean, conclusion: string | null): CheckState =>
  !isCompleted ? 'pending' : passingConclusions.includes(conclusion ?? '') ? 'passing' : 'failing'

export const checksOf = ({ checks }: Pick<PullRequestStep, 'checks'>): CheckState => {
  const states = Object.values(checks)
  return states.includes('failing')
    ? 'failing'
    : states.length === 0 || states.includes('pending')
      ? 'pending'
      : 'passing'
}

export const withRecordedReviews = (
  read: PullRequestStep,
  recorded: PullRequestStep,
  headSha = read.headSha,
): PullRequestStep => ({
  ...read,
  headSha,
  review: recorded.review,
  comments: recorded.comments,
  checks: {
    ...(read.headSha === headSha ? read.checks : {}),
    ...(recorded.headSha === headSha ? recorded.checks : {}),
  },
})

export const unresolvedCommentsOf = ({ comments }: Pick<PullRequestStep, 'comments'>) =>
  comments.filter((comment) => !comment.isResolved)

export const reviewPromptOf = (pullRequest: Pick<PullRequestStep, 'number' | 'comments'>) =>
  [
    `Address the review comments on pull request #${pullRequest.number}, then commit:`,
    ...unresolvedCommentsOf(pullRequest).map(
      ({ path, line, author, body }) => `- ${path}${line === null ? '' : `:${line}`} (${author}): ${body}`,
    ),
  ].join('\n')

type ShownCommit = Readonly<{ sha: string; message: string; author: string; committedAt: string }>
const maximumShownCommitPatchCharacters = 400_000

export const pullRequestCommitsReadingOf = (
  commits: readonly ShownCommit[],
  diffs: readonly string[],
  total: number,
) => {
  const newestFirst = commits.map((commit, index) => ({ commit, diff: diffs[index] ?? '' })).toReversed()
  const log = newestFirst
    .flatMap(({ commit: { sha, message, author, committedAt } }) => {
      const [subject = '', ...body] = message.split('\n')
      return [sha, subject, author, committedAt, body.join('\n').trim()]
    })
    .join('\0')
  const patches = newestFirst.map(({ commit, diff }) => `\0${commit.sha}\n${diff}`).join('')
  const isCut = patches.length > maximumShownCommitPatchCharacters
  return {
    isLive: false,
    log,
    commitPatches: isCut ? patches.slice(0, maximumShownCommitPatchCharacters) : patches,
    hasMoreCommits: total > commits.length,
    truncated: isCut,
    cut: isCut ? ['commitPatches'] : [],
  }
}
