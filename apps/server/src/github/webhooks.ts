import { createHmac, timingSafeEqual } from 'node:crypto'
import { checkStateOf, type PullRequestStep, type ReviewComment } from '@spyria/conversation/server'

export type GitHubPullRequest = {
  number: number
  html_url: string
  title: string
  state: string
  draft?: boolean
  merged?: boolean
  merged_at?: string | null
  head: { sha: string; ref?: string }
  updated_at?: string
  mergeable?: boolean | null
  commits?: number
  changed_files?: number
  additions?: number
  deletions?: number
}
type Check = { id: number; head_sha: string; conclusion: string | null; pull_requests?: { number: number }[] }
type WebhookComment = {
  id: number
  path: string
  line?: number | null
  original_line?: number | null
  user: { login: string }
  body: string
}
export type WebhookPayload = {
  action?: string
  repository?: { full_name: string }
  pull_request?: GitHubPullRequest
  review?: { id?: number; state: string; user?: { type?: string } | null }
  comment?: WebhookComment
  thread?: { comments: { id: number }[] }
  check_suite?: Check
  check_run?: Check
}

const reviewStates = ['approved', 'changes_requested', 'commented'] as const

export const isSignedBy = (secret: string, body: string, signature: string | undefined) => {
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`)
  const given = Buffer.from(signature ?? '')
  return expected.length === given.length && timingSafeEqual(expected, given)
}

export const pullRequestStepOf = (
  repository: string,
  pullRequest: GitHubPullRequest,
  previous?: PullRequestStep,
): PullRequestStep => {
  const changes =
    pullRequest.changed_files !== undefined
      ? {
          files: pullRequest.changed_files,
          additions: pullRequest.additions ?? 0,
          deletions: pullRequest.deletions ?? 0,
        }
      : previous?.changes
  const headBranch = pullRequest.head.ref ?? previous?.headBranch
  return {
    type: 'pull_request',
    repository,
    number: pullRequest.number,
    url: pullRequest.html_url,
    title: pullRequest.title,
    state:
      pullRequest.merged || pullRequest.merged_at || previous?.state === 'merged'
        ? 'merged'
        : pullRequest.state === 'closed'
          ? 'closed'
          : pullRequest.draft
            ? 'draft'
            : 'open',
    headSha: pullRequest.head.sha,
    commits: pullRequest.commits ?? previous?.commits ?? 0,
    checks: previous?.headSha === pullRequest.head.sha ? previous.checks : {},
    review: previous?.review ?? null,
    comments: previous?.comments ?? [],
    ...(changes && { changes }),
    ...((pullRequest.updated_at ?? previous?.updatedAt) && {
      updatedAt: pullRequest.updated_at ?? previous?.updatedAt,
    }),
    ...(headBranch && { headBranch }),
  }
}

const isOlderThan = (pullRequest: GitHubPullRequest, step: PullRequestStep) =>
  pullRequest.updated_at !== undefined &&
  step.updatedAt !== undefined &&
  Date.parse(pullRequest.updated_at) < Date.parse(step.updatedAt)

const checkOf = (event: string, payload: WebhookPayload) =>
  event === 'check_suite' ? payload.check_suite : event === 'check_run' ? payload.check_run : undefined

export const pullRequestNumbersOf = (event: string, payload: WebhookPayload) =>
  payload.pull_request
    ? [payload.pull_request.number]
    : (checkOf(event, payload)?.pull_requests ?? []).map(({ number }) => number)

export const changesRequestedReviewIdOf = (event: string, { action, review }: WebhookPayload) =>
  event === 'pull_request_review' &&
  action === 'submitted' &&
  review?.state.toLowerCase() === 'changes_requested' &&
  review.user?.type !== 'Bot' &&
  Number.isSafeInteger(review.id)
    ? review.id
    : undefined

const commentOf = (comment: WebhookComment): ReviewComment => ({
  id: comment.id,
  path: comment.path,
  line: comment.line ?? comment.original_line ?? null,
  author: comment.user.login,
  body: comment.body,
  isResolved: false,
})

export const updatedPullRequest = (step: PullRequestStep, event: string, payload: WebhookPayload): PullRequestStep => {
  const { action, comment, review, thread } = payload
  const check = checkOf(event, payload)
  if (event === 'pull_request' && payload.pull_request)
    return isOlderThan(payload.pull_request, step)
      ? step
      : pullRequestStepOf(step.repository, payload.pull_request, step)
  if (event === 'pull_request_review' && review) {
    const state = review.state.toLowerCase()
    const reviewState = reviewStates.find((known) => known === state) ?? null
    if (action === 'submitted' && reviewState) return { ...step, review: reviewState }
    return action === 'dismissed' ? { ...step, review: null } : step
  }
  if (event === 'pull_request_review_comment' && comment) {
    const others = step.comments.filter(({ id }) => id !== comment.id)
    if (action === 'deleted') return { ...step, comments: others }
    const kept = step.comments.find(({ id }) => id === comment.id)
    const updated = { ...commentOf(comment), isResolved: kept?.isResolved ?? false }
    return {
      ...step,
      comments: kept ? step.comments.map((known) => (known === kept ? updated : known)) : [...others, updated],
    }
  }
  if (event === 'pull_request_review_thread' && thread) {
    const ids = new Set(thread.comments.map(({ id }) => id))
    const isResolved = action === 'resolved'
    return { ...step, comments: step.comments.map((known) => (ids.has(known.id) ? { ...known, isResolved } : known)) }
  }
  if (!check || check.head_sha !== step.headSha) return step
  const state = checkStateOf(action === 'completed', check.conclusion)
  return { ...step, checks: { ...step.checks, [`${event}:${check.id}`]: state } }
}
