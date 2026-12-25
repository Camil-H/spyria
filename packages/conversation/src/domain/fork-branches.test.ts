import { expect, test } from 'bun:test'
import { otherForkableBranchesOf } from './fork-branches.ts'

const repositories = [
  { fullName: 'acme/app', defaultBranch: 'main' },
  { fullName: 'acme/docs', defaultBranch: 'release' },
]
const branches = ['main', 'develop', 'release', 'spyria/fix-totals-1a2b3c', 'spyria/other-chat-5e6f7a']

test("a fork may work on any other branch of its repository but the chat's base branch and the repository's default branch", () => {
  expect(
    otherForkableBranchesOf(branches, {
      repository: 'acme/app',
      baseBranch: 'develop',
      workingBranch: null,
      repositories,
    }),
  ).toEqual(['release', 'spyria/fix-totals-1a2b3c', 'spyria/other-chat-5e6f7a'])
  expect(
    otherForkableBranchesOf(branches, {
      repository: 'acme/other',
      baseBranch: 'main',
      workingBranch: null,
      repositories,
    }),
  ).toEqual(['develop', 'release', 'spyria/fix-totals-1a2b3c', 'spyria/other-chat-5e6f7a'])
})

test("the chat's own working branch is not offered among the other branches, since the fork picks it as its current branch", () => {
  expect(
    otherForkableBranchesOf(branches, {
      repository: 'acme/app',
      baseBranch: 'develop',
      workingBranch: 'spyria/fix-totals-1a2b3c',
      repositories,
    }),
  ).toEqual(['release', 'spyria/other-chat-5e6f7a'])
})
