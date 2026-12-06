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
