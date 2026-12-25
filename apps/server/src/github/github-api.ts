import { createHash, createPrivateKey, createSign } from 'node:crypto'
import { createBoundedCache, createSingleflight, withRetries } from '@spyria/kernel'
import type { GitHubPullRequest } from './webhooks.ts'

export type GitHubUrls = { apiUrl: string; webUrl: string }
export type UserTokens = { accessToken: string; refreshToken: string | null; accessExpiresAt: Date | null }
type Installation = { id: number }
type Requested = { token?: string; method?: string; body?: object; baseUrl?: string; accept?: string }
export type GitHubCommit = {
  sha: string
  commit: { message: string; author: { name: string; date: string } | null }
}
type GraphQlAnswer<Result> = { data?: Result; errors?: { type?: string; message: string }[] }
export type GitHubIssue = {
  number: number
  html_url: string
  title: string
  state: string
  body: string | null
  user: { login: string } | null
  labels: (string | { name?: string })[]
  comments: number
  updated_at: string
}
export type GitHubComment = { user: { login: string } | null; body: string | null }
export type GitHubCheckRun = {
  id: number
  name: string
  status: string
  conclusion: string | null
  html_url: string
  app: { slug: string } | null
}
export type GitHubJobStep = { name: string; status: string; conclusion: string | null }
export type GitHubCheckAnnotation = {
  path: string
  start_line: number
  end_line: number
  annotation_level: string
  title: string | null
  message: string
}
export type GitHubReviewThreads = {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: {
          path: string
          line: number | null
          originalLine: number | null
          isResolved: boolean
          isOutdated: boolean
          comments: { nodes: { author: { login: string } | null; body: string }[] }
        }[]
      }
    } | null
  } | null
}
export type GitHubReview = {
  id: number
  state: string
  body: string | null
  user: { login: string; type: string } | null
}
export type GitHubReviewComment = { path: string; line: number | null; original_line: number | null; body: string }
type CreatedApp = {
  id: number
  slug: string
  client_id: string
  client_secret: string
  webhook_secret: string
  pem: string
}

export const githubDotCom: GitHubUrls = { apiUrl: 'https://api.github.com', webUrl: 'https://github.com' }
const reviewThreadsQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          path line originalLine isResolved isOutdated
          comments(first: 50) { nodes { author { login } body } }
        }
      }
    }
  }
}`
const requestTimeoutMilliseconds = 15_000
const maximumCachedReads = 300
const maximumCachedReadLength = 128 * 1024
const jwtLifetimeSeconds = 540
const clockSkewSeconds = 60

export class GitHubRequestFailed extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly githubMessage: string,
  ) {
    super(`${githubMessage} (${status})`)
  }
}

const pathOf = (requested: string) =>
  (requested.split('?')[0] ?? requested).replace(/^\/app-manifests\/[^/]+/, '/app-manifests/{code}')

const base64urlOf = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

export const appJwtOf = (appId: string, privateKey: string, now = Date.now()) => {
  const issuedAt = Math.floor(now / 1000) - clockSkewSeconds
  const unsigned = `${base64urlOf({ alg: 'RS256', typ: 'JWT' })}.${base64urlOf({ iat: issuedAt, exp: issuedAt + jwtLifetimeSeconds, iss: appId })}`
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(createPrivateKey(privateKey), 'base64url')}`
}

export const createGitHubApi = ({ apiUrl, webUrl }: GitHubUrls) => {
  const graphqlBaseUrl = apiUrl.replace(/\/v3$/, '')
  // GitHub's ETags vary with the Authorization header and it answers 304 only when the caller's own representation
  // matches, so a cached read keyed by URL alone is never served to a token that would see something else.
  const cachedReads = createBoundedCache<string, { etag: string; text: string }>(maximumCachedReads)
  const readsInFlight = createSingleflight<string>()
  const send = (
    path: string,
    { token, method = 'GET', body, baseUrl = apiUrl, accept = 'application/vnd.github+json' }: Requested,
    headers: Record<string, string>,
  ) => {
    const sent = (signal: AbortSignal) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          accept,
          ...(token && { authorization: `Bearer ${token}` }),
          'x-github-api-version': '2022-11-28',
          ...(body && { 'content-type': 'application/json' }),
          ...headers,
        },
        body: body && JSON.stringify(body),
        signal,
      })
    return method === 'GET' || path === '/graphql'
      ? withRetries(sent, { timeoutMilliseconds: requestTimeoutMilliseconds })
      : sent(AbortSignal.timeout(requestTimeoutMilliseconds))
  }
  const failureOf = async (response: Response, method: string, path: string) => {
    const { message } = (await response.json().catch(() => ({}))) as { message?: string }
    return new GitHubRequestFailed(response.status, method, pathOf(path), message ?? response.statusText)
  }
  const read = (path: string, requested: Requested) => {
    const url = `${requested.accept ?? ''} ${requested.baseUrl ?? apiUrl}${path}`
    const tokenDigest = createHash('sha512')
      .update(requested.token ?? '')
      .digest('base64url')
    return readsInFlight(`${tokenDigest} ${url}`, async () => {
      const cached = cachedReads.get(url)
      const response = await send(path, requested, cached ? { 'if-none-match': cached.etag } : {})
      if (cached && response.status === 304) return cached.text
      if (!response.ok) throw await failureOf(response, 'GET', path)
      const text = await response.text()
      const etag = response.headers.get('etag')
      if (etag && text.length <= maximumCachedReadLength) cachedReads.set(url, { etag, text })
      else cachedReads.delete(url)
      return text
    })
  }
  const request = async <Result>(path: string, requested: Requested) => {
    const { method = 'GET' } = requested
    if (method === 'GET') return JSON.parse(await read(path, requested)) as Result
    const response = await send(path, requested, {})
    if (!response.ok) throw await failureOf(response, method, path)
    return (await response.json()) as Result
  }
  const userTokensOf = async (parameters: Record<string, string>): Promise<UserTokens> => {
    const response = await fetch(`${webUrl}/login/oauth/access_token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(parameters),
      signal: AbortSignal.timeout(requestTimeoutMilliseconds),
    })
    const tokens = (await response.json().catch(() => ({}))) as Record<string, string | number | undefined>
    if (!response.ok || typeof tokens.access_token !== 'string')
      throw new GitHubRequestFailed(
        response.status,
        'POST',
        '/login/oauth/access_token',
        String(tokens.error ?? response.statusText),
      )
    return {
      accessToken: tokens.access_token,
      refreshToken: typeof tokens.refresh_token === 'string' ? tokens.refresh_token : null,
      accessExpiresAt: typeof tokens.expires_in === 'number' ? new Date(Date.now() + tokens.expires_in * 1000) : null,
    }
  }
  return {
    app: (jwt: string) => request<{ id: number }>('/app', { token: jwt }),
    installations: (jwt: string) => request<Installation[]>('/app/installations?per_page=100', { token: jwt }),
    repositoryInstallation: (jwt: string, fullName: string) =>
      request<Installation>(`/repos/${fullName}/installation`, { token: jwt }),
    installationToken: async (jwt: string, installationId: number, scope?: object) =>
      (
        await request<{ token: string }>(`/app/installations/${installationId}/access_tokens`, {
          token: jwt,
          method: 'POST',
          body: scope ?? {},
        })
      ).token,
    installationRepositories: (token: string) =>
      request<{ repositories: { full_name: string; default_branch: string }[] }>(
        '/installation/repositories?per_page=100',
        { token },
      ),
    branches: (token: string, fullName: string) =>
      request<{ name: string }[]>(`/repos/${fullName}/branches?per_page=100`, { token }),
    user: (token: string) =>
      request<{ login: string; id: number; name: string | null; email: string | null }>('/user', { token }),
    authorizeUrlOf: (clientId: string, redirectUri: string, state: string) =>
      `${webUrl}/login/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state })}`,
    exchangeCode: (clientId: string, clientSecret: string, code: string) =>
      userTokensOf({ client_id: clientId, client_secret: clientSecret, code }),
    refresh: (clientId: string, clientSecret: string, refreshToken: string) =>
      userTokensOf({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    createPullRequest: (
      token: string,
      fullName: string,
      body: { title: string; body: string; head: string; base: string },
    ) => request<GitHubPullRequest>(`/repos/${fullName}/pulls`, { token, method: 'POST', body }),
    pullRequest: (token: string, fullName: string, number: number) =>
      request<GitHubPullRequest>(`/repos/${fullName}/pulls/${number}`, { token }),
    updatePullRequest: (token: string, fullName: string, number: number, change: { title?: string; body?: string }) =>
      request<GitHubPullRequest>(`/repos/${fullName}/pulls/${number}`, { token, method: 'PATCH', body: change }),
    reviewThreads: async (token: string, fullName: string, number: number) => {
      const [owner, name] = fullName.split('/')
      const answer = await request<GraphQlAnswer<GitHubReviewThreads>>('/graphql', {
        token,
        method: 'POST',
        body: { query: reviewThreadsQuery, variables: { owner, name, number } },
        baseUrl: graphqlBaseUrl,
      })
      const [error] = answer.errors ?? []
      if (error)
        throw new GitHubRequestFailed(error.type === 'NOT_FOUND' ? 404 : 422, 'POST', '/graphql', error.message)
      return answer.data?.repository?.pullRequest?.reviewThreads.nodes
    },
    review: (token: string, fullName: string, number: number, reviewId: number) =>
      request<GitHubReview>(`/repos/${fullName}/pulls/${number}/reviews/${reviewId}`, { token }),
    reviewComments: (token: string, fullName: string, number: number, reviewId: number) =>
      request<GitHubReviewComment[]>(`/repos/${fullName}/pulls/${number}/reviews/${reviewId}/comments?per_page=100`, {
        token,
      }),
    collaboratorPermission: (token: string, fullName: string, login: string) =>
      request<{ permission: string }>(`/repos/${fullName}/collaborators/${encodeURIComponent(login)}/permission`, {
        token,
      }),
    checkRuns: (token: string, fullName: string, sha: string) =>
      request<{ check_runs: GitHubCheckRun[] }>(`/repos/${fullName}/commits/${sha}/check-runs?per_page=100`, { token }),
    checkRunAnnotations: (token: string, fullName: string, checkRunId: number) =>
      request<GitHubCheckAnnotation[]>(`/repos/${fullName}/check-runs/${checkRunId}/annotations?per_page=50`, {
        token,
      }),
    job: (token: string, fullName: string, jobId: number) =>
      request<{ steps: GitHubJobStep[] }>(`/repos/${fullName}/actions/jobs/${jobId}`, { token }),
    pullRequestCommits: (token: string, fullName: string, number: number) =>
      request<GitHubCommit[]>(`/repos/${fullName}/pulls/${number}/commits?per_page=100`, { token }),
    commitDiff: (token: string, fullName: string, sha: string) =>
      read(`/repos/${fullName}/commits/${sha}`, { token, accept: 'application/vnd.github.diff' }),
    jobLog: (token: string, fullName: string, jobId: number) =>
      read(`/repos/${fullName}/actions/jobs/${jobId}/logs`, { token }),
    searchIssues: (token: string, query: string) =>
      request<{ items: GitHubIssue[] }>(
        `/search/issues?${new URLSearchParams({ q: query, sort: 'updated', order: 'desc', per_page: '30' })}`,
        { token },
      ),
    issue: (token: string, fullName: string, number: number) =>
      request<GitHubIssue>(`/repos/${fullName}/issues/${number}`, { token }),
    issueComments: (token: string, fullName: string, number: number) =>
      request<GitHubComment[]>(`/repos/${fullName}/issues/${number}/comments?per_page=100`, { token }),
    cloneUrlOf: (fullName: string) => `${webUrl}/${fullName}.git`,
    newAppUrlOf: (organization: string | undefined, state: string) =>
      `${webUrl}${organization ? `/organizations/${organization}` : ''}/settings/apps/new?${new URLSearchParams({ state })}`,
    convertManifest: (code: string) =>
      request<CreatedApp>(`/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST' }),
    installationUrlOf: (slug: string) => `${webUrl}/apps/${encodeURIComponent(slug)}/installations/new`,
  }
}

export type GitHubApi = ReturnType<typeof createGitHubApi>
