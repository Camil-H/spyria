import { expect, test } from 'bun:test'
import { type BranchPullRequest, branchPullRequestsOf, checksLabelOf } from './pull-requests.ts'

const pullRequest = (
  number: number,
  headBranch?: string,
  state: BranchPullRequest['state'] = 'merged',
): BranchPullRequest & { type: 'pull_request' } => ({
  type: 'pull_request',
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/app/pull/${number}`,
  state,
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
  expect(branchPullRequestsOf([shards], 'spyria/timings-0d3c9a')).toEqual({ current: undefined, earlier: [shards] })
})

test('a pull request recorded without its branch is on the working branch only while it is open', () => {
  const merged = pullRequest(9)
  const open = pullRequest(9, undefined, 'open')
  const shards = pullRequest(12, 'spyria/shards-0d3c9a')
  expect(branchPullRequestsOf([merged, { type: 'dev_loop' }], 'spyria/timings-0d3c9a')).toEqual({
    current: undefined,
    earlier: [merged],
  })
  expect(branchPullRequestsOf([shards, open], 'spyria/timings-0d3c9a')).toEqual({ current: open, earlier: [shards] })
})

test('checks read failing over running over passing, and nothing when none reported', () => {
  expect(checksLabelOf({ checks: {} })).toBeUndefined()
  expect(checksLabelOf({ checks: { a: 'passing', b: 'pending' } })).toBe('Checks running')
  expect(checksLabelOf({ checks: { a: 'pending', b: 'failing' } })).toBe('Checks failing')
  expect(checksLabelOf({ checks: { a: 'passing' } })).toBe('Checks passing')
})
