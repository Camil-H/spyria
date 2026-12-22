import { expect, test } from 'bun:test'
import { forkableBranchesOf } from './fork-branches.ts'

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
