import { isStableVersion } from './versions.ts'

export const spyriaRepository = 'Camil-H/spyria'
const checkEveryMilliseconds = 6 * 60 * 60_000
const retryAfterFailureMilliseconds = 15 * 60_000
export const releaseCheckTimeoutMilliseconds = 4_000

export type LatestRelease = { version: string; notesUrl: string }

export const releaseNotesUrlOf = (version: string) => `https://github.com/${spyriaRepository}/releases/tag/v${version}`

export const createReleaseCheck = ({
  githubApi = 'https://api.github.com',
  now = Date.now,
}: {
  githubApi?: string
  now?: () => number
} = {}) => {
  let known: { release: LatestRelease | null; checkedAt: number; nextCheckAt: number } | undefined
  const fetchLatest = async (): Promise<LatestRelease | null> => {
    const response = await fetch(`${githubApi}/repos/${spyriaRepository}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(releaseCheckTimeoutMilliseconds),
    })
    if (!response.ok) throw new Error(`GitHub answered ${response.status} for the latest release`)
    const { tag_name: tag } = (await response.json()) as { tag_name?: string }
    const version = String(tag ?? '').replace(/^v/, '')
    return isStableVersion(version) ? { version, notesUrl: releaseNotesUrlOf(version) } : null
  }
  return async ({ fresh = false }: { fresh?: boolean } = {}) => {
    if (!fresh && known && now() < known.nextCheckAt) return known.release
    const checkedAt = now()
    const release = await fetchLatest().catch(() => undefined)
    if (fresh && release === undefined) return null
    known =
      release === undefined
        ? { release: known?.release ?? null, checkedAt, nextCheckAt: checkedAt + retryAfterFailureMilliseconds }
        : { release, checkedAt, nextCheckAt: checkedAt + checkEveryMilliseconds }
    return known.release
  }
}

export type ReleaseCheck = ReturnType<typeof createReleaseCheck>
