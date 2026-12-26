export const repository = 'Camil-H/spyria'
export const githubApi = 'https://api.github.com'

export const signedInGithubToken = (gh = Bun.which('gh', { PATH: process.env.PATH ?? '' })) => {
  if (gh === null) return undefined
  const answer = Bun.spawnSync([gh, 'auth', 'token', '--hostname', 'github.com'], { stdout: 'pipe', stderr: 'ignore' })
  return (answer.exitCode === 0 && answer.stdout.toString().trim()) || undefined
}

export type GithubAccess = { token?: string; api?: string }

export const signedInAccess = (): GithubAccess => ({ token: signedInGithubToken() })

export const fetchFromRepository = (
  path: string,
  { token, api = githubApi }: GithubAccess,
  { accept = 'application/vnd.github+json', timeoutMilliseconds = 15_000 } = {},
) =>
  fetch(`${api}/repos/${repository}/${path}`, {
    headers: { accept, ...(token !== undefined && { authorization: `Bearer ${token}` }) },
    signal: AbortSignal.timeout(timeoutMilliseconds),
  })

export const accessAdvice = `sign in with gh auth login to an account that can read ${repository}, then run this again`
