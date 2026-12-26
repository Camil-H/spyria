import type { UpgradeRequest } from './upgrade-requests.ts'
import type { UpgradeObservation, UpgradeStatus } from './upgrader.ts'
import { isNewerVersion } from './versions.ts'

const clockSlackMilliseconds = 10_000
const startWindowMilliseconds = 5 * 60_000
const handOverWindowMilliseconds = 10 * 60_000

export const upgradeRunningMessage = 'An upgrade of Spyria is already running'
export const notHandedOverMessage = 'Spyria could not hand the upgrade over: try again'

const ageOf = (request: UpgradeRequest, now: number) => now - Date.parse(request.requestedAt)
const sinceSentOf = (request: UpgradeRequest, now: number) => now - Date.parse(request.sentAt ?? request.requestedAt)

export const isStartedSince = (request: UpgradeRequest, at: string) =>
  Date.parse(at) >= Date.parse(request.requestedAt) - clockSlackMilliseconds

export const isHandOverLate = (request: UpgradeRequest, now: number) =>
  ageOf(request, now) >= handOverWindowMilliseconds

export const upgradeStatusOf = ({
  request,
  version,
  observation,
  now,
}: {
  request: UpgradeRequest | undefined
  version: string
  observation: UpgradeObservation
  now: number
}): UpgradeStatus | null => {
  if (!request || !isNewerVersion(request.version, version)) return observation.lastUpgrade
  const requested = { from: request.fromVersion, to: request.version }
  const run = observation.runSinceRequest
  if (run) return { state: run.state, ...requested, at: run.at, ...(run.message && { message: run.message }) }
  const asked = { ...requested, at: request.requestedAt }
  if (request.outcome === 'refused') return { state: 'failed', ...asked, message: request.refusal ?? '' }
  if (request.outcome === 'queued')
    return isHandOverLate(request, now)
      ? { state: 'failed', ...asked, message: notHandedOverMessage }
      : { state: 'running', ...asked }
  return sinceSentOf(request, now) < startWindowMilliseconds
    ? { state: 'running', ...asked }
    : { state: 'failed', ...asked, message: observation.unseenRunMessage }
}

export const isUpgradeUnderWay = (status: UpgradeStatus | null, observation: UpgradeObservation) =>
  status?.state === 'running' || observation.isRunning
