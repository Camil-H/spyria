type Repository = Readonly<{ fullName: string; defaultBranch: string }>

export const forkableBranchesOf = (
  branches: readonly string[],
  {
    repository,
    baseBranch,
    repositories,
  }: { repository: string; baseBranch: string | null; repositories: readonly Repository[] },
) => {
  const defaultBranch = repositories.find(({ fullName }) => fullName === repository)?.defaultBranch
  return branches.filter((branch) => branch !== baseBranch && branch !== defaultBranch)
}

export const startBranchesOf = (
  branches: readonly string[],
  { baseBranch, chatBranch }: { baseBranch: string | null; chatBranch: string | null },
) => [...new Set([baseBranch, chatBranch, ...branches].filter((branch): branch is string => branch !== null))]
