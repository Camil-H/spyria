import { expect, test } from 'bun:test'
import { forkableBranchesOf, startBranchesOf } from './fork-branches.ts'

const repositories = [
  { fullName: 'acme/app', defaultBranch: 'main' },
  { fullName: 'acme/docs', defaultBranch: 'release' },
]

test("a fork may work on any branch of its repository but the chat's base branch and the repository's default branch", () => {
  const branches = ['main', 'develop', 'release', 'spyria/fix-totals-1a2b3c']
  expect(forkableBranchesOf(branches, { repository: 'acme/app', baseBranch: 'develop', repositories })).toEqual([
    'release',
    'spyria/fix-totals-1a2b3c',
  ])
  expect(forkableBranchesOf(branches, { repository: 'acme/other', baseBranch: 'main', repositories })).toEqual([
    'develop',
    'release',
    'spyria/fix-totals-1a2b3c',
  ])
})

test("a new branch for a fork starts from the chat's base branch or its own branch, listed first, or from any other branch of its repository", () => {
  expect(
    startBranchesOf(['main', 'develop', 'release', 'spyria/fix-totals-1a2b3c'], {
      baseBranch: 'develop',
      chatBranch: 'spyria/fix-totals-1a2b3c',
    }),
  ).toEqual(['develop', 'spyria/fix-totals-1a2b3c', 'main', 'release'])
  expect(startBranchesOf([], { baseBranch: 'main', chatBranch: 'spyria/never-pushed-9f8e7d' })).toEqual([
    'main',
    'spyria/never-pushed-9f8e7d',
  ])
})
