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
