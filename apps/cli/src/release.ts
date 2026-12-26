import { accessAdvice, fetchFromRepository, type GithubAccess, repository, signedInAccess } from './github.ts'

export const defaultImages = 'ghcr.io/camil-h'
export const cliVersion = process.env.SPYRIA_CLI_VERSION || 'dev'

export const releaseFileUrlOf = (version: string, path: string) =>
  `https://raw.githubusercontent.com/${repository}/v${version}/${path}`
export const releaseNotesUrlOf = (version: string) => `https://github.com/${repository}/releases/tag/v${version}`

export const latestVersion = async (access: GithubAccess = signedInAccess()) => {
  const response = await fetchFromRepository('releases/latest', access)
  if (!response.ok) throw new Error(`GitHub did not name the latest release (${response.status}): ${accessAdvice}`)
  const { tag_name: tag } = (await response.json()) as { tag_name: string }
  return tag.replace(/^v/, '')
}

const stableVersionPattern = /^(\d+)\.(\d+)\.(\d+)$/
const partsOf = (version: string) => version.match(stableVersionPattern)?.slice(1).map(Number)

export const isStableVersion = (version: string) => stableVersionPattern.test(version)

export const isNewerVersion = (candidate: string, current: string) => {
  const candidateParts = partsOf(candidate)
  const currentParts = partsOf(current)
  if (!candidateParts || !currentParts) return false
  const firstDifference = candidateParts.findIndex((part, index) => part !== currentParts[index])
  return firstDifference >= 0 && (candidateParts[firstDifference] ?? 0) > (currentParts[firstDifference] ?? 0)
}

export const isPublishedRelease = async (version: string, access: GithubAccess = signedInAccess()) => {
  const response = await fetchFromRepository(`releases/tags/v${version}`, access)
  if (!response.ok) return false
  const { draft, prerelease } = (await response.json()) as { draft?: boolean; prerelease?: boolean }
  return draft !== true && prerelease !== true
}

export const releaseSignerOf = (version: string) => ({
  identity: `^https://github\\.com/${repository}/\\.github/workflows/publish(-manifest)?\\.yml@refs/tags/v${version.replaceAll('.', '\\.')}$`,
  issuer: 'https://token.actions.githubusercontent.com',
})
