type Repository = Readonly<{ fullName: string; defaultBranch: string }>

export const otherForkableBranchesOf = (
  branches: readonly string[],
  {
    repository,
    baseBranch,
    workingBranch,
    repositories,
  }: {
    repository: string
    baseBranch: string | null
    workingBranch: string | null
    repositories: readonly Repository[]
  },
) => {
  const defaultBranch = repositories.find(({ fullName }) => fullName === repository)?.defaultBranch
  return branches.filter((branch) => branch !== baseBranch && branch !== defaultBranch && branch !== workingBranch)
}
