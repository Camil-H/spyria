import { expect, test } from 'bun:test'
import { startBranchRefusalOf, startedBranchOf } from './branches.ts'
import type { PullRequestStep } from './pull-requests.ts'

const pullRequestIn = (state: PullRequestStep['state'], headBranch?: string): PullRequestStep => ({
  type: 'pull_request',
  repository: 'acme/app',
  number: 12,
  url: 'https://github.com/acme/app/pull/12',
  title: 'Fix the invoice tax',
  state,
  headSha: 'a'.repeat(40),
  commits: 2,
  checks: {},
  review: null,
  comments: [],
  ...(headBranch && { headBranch }),
})

test('a started branch is named after the work and the chat, and a name with no letter or digit names none', () => {
  expect(startedBranchOf('Fix the Invoice Tax!', '0d3c9a7e-1111')).toBe('spyria/fix-the-invoice-tax-0d3c9a')
  expect(startedBranchOf('Élan — suite', 'abcdef12')).toBe('spyria/elan-suite-abcdef')
  expect(startedBranchOf('x'.repeat(80), 'abcdef12')).toBe(`spyria/${'x'.repeat(40)}-abcdef`)
  expect(startedBranchOf(' — ', 'abcdef12')).toBeUndefined()
})

test("a new branch starts on the owner's turns once the working branch has no open pull request", () => {
  const onWorkingBranch = 'spyria/invoices-0d3c9a'
  expect(startBranchRefusalOf(undefined, onWorkingBranch, 'Rita', true)).toBeUndefined()
  expect(startBranchRefusalOf(pullRequestIn('merged'), onWorkingBranch, 'Rita', true)).toBeUndefined()
  expect(startBranchRefusalOf(pullRequestIn('closed', onWorkingBranch), onWorkingBranch, 'Rita', true)).toBeUndefined()
  expect(startBranchRefusalOf(pullRequestIn('open', 'spyria/earlier-0d3c9a'), onWorkingBranch, 'Rita', true)).toBe(
    undefined,
  )
  expect(startBranchRefusalOf(pullRequestIn('open'), onWorkingBranch, 'Rita', true)).toBe(
    'Pull request #12 is still open: start a new branch once it is merged or closed',
  )
  expect(startBranchRefusalOf(pullRequestIn('draft', onWorkingBranch), onWorkingBranch, 'Rita', true)).toBe(
    'Pull request #12 is still open: start a new branch once it is merged or closed',
  )
  expect(startBranchRefusalOf(undefined, onWorkingBranch, 'Rita', false)).toBe(
    "Only Rita's prompts start a new branch in this chat",
  )
})
