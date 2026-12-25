import { expect, test } from 'bun:test'
import { type BranchPullRequest, branchPullRequestsOf, checksLabelOf } from './pull-requests.ts'

const pullRequest = (number: number, headBranch?: string): BranchPullRequest & { type: 'pull_request' } => ({
  type: 'pull_request',
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  state: 'merged',
  checks: {},
  ...(headBranch && { headBranch }),
})

test("the working branch's pull request is the newest one on it, and every other pull request of the chat is earlier", () => {
  const timings = pullRequest(14, 'spyria/timings-0d3c9a')
  const shards = pullRequest(12, 'spyria/shards-0d3c9a')
  const first = pullRequest(9)
  expect(branchPullRequestsOf([timings, shards, first], 'spyria/timings-0d3c9a')).toEqual({
    current: timings,
    earlier: [shards, first],
  })
  expect(branchPullRequestsOf([shards, first, { type: 'dev_loop' }], 'spyria/timings-0d3c9a')).toEqual({
    current: first,
    earlier: [shards],
  })
  expect(branchPullRequestsOf([shards], 'spyria/timings-0d3c9a')).toEqual({ current: undefined, earlier: [shards] })
})

test('checks read failing over running over passing, and nothing when none reported', () => {
  expect(checksLabelOf({ checks: {} })).toBeUndefined()
  expect(checksLabelOf({ checks: { a: 'passing', b: 'pending' } })).toBe('Checks running')
  expect(checksLabelOf({ checks: { a: 'pending', b: 'failing' } })).toBe('Checks failing')
  expect(checksLabelOf({ checks: { a: 'passing' } })).toBe('Checks passing')
})
