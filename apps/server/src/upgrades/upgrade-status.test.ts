import { expect, test } from 'bun:test'
import type { UpgradeRequest } from './upgrade-requests.ts'
import { isUpgradeUnderWay, notHandedOverMessage, upgradeStatusOf } from './upgrade-status.ts'
import type { UpgradeObservation, UpgradeRun, UpgradeStatus } from './upgrader.ts'

const requestedAt = '2026-12-07T00:00:00.000Z'
const minutesAfterRequest = (minutes: number) => Date.parse(requestedAt) + minutes * 60_000
const unseenRunMessage = 'The upgrade job did not start or did not finish: its log says why'
const lastUpgrade: UpgradeStatus = {
  state: 'failed',
  from: '1.2.0',
  to: '1.3.0',
  at: '2026-12-01T00:00:00Z',
  message: 'Old',
}
const requestOf = (outcome: UpgradeRequest['outcome']): UpgradeRequest => ({
  id: 'request-1',
  version: '1.4.0',
  fromVersion: '1.3.0',
  requestedAt,
  outcome,
  refusal: outcome === 'refused' ? 'Cloud Run answered 403: denied' : null,
  sentAt: outcome === 'sent' ? requestedAt : null,
})
const observationOf = (runSinceRequest: UpgradeRun | null, isRunning = false): UpgradeObservation => ({
  isAvailable: true,
  isRunning,
  runSinceRequest,
  lastUpgrade,
  unseenRunMessage,
})
const runs: Record<string, UpgradeRun | null> = {
  none: null,
  running: { state: 'running', at: '2026-12-07T00:00:05Z' },
  succeeded: { state: 'succeeded', at: '2026-12-07T00:00:05Z' },
  failed: { state: 'failed', at: '2026-12-07T00:00:05Z', message: 'The upgrade job failed: its log says why' },
}
const requested = { from: '1.3.0', to: '1.4.0' }
const waiting = { state: 'running', ...requested, at: requestedAt }
const expectedWithoutRun: Record<UpgradeRequest['outcome'], Record<number, object>> = {
  queued: {
    1: waiting,
    7: waiting,
    11: { state: 'failed', ...requested, at: requestedAt, message: notHandedOverMessage },
  },
  sent: {
    1: waiting,
    7: { state: 'failed', ...requested, at: requestedAt, message: unseenRunMessage },
    11: { state: 'failed', ...requested, at: requestedAt, message: unseenRunMessage },
  },
  refused: Object.fromEntries(
    [1, 7, 11].map((minutes) => [
      minutes,
      { state: 'failed', ...requested, at: requestedAt, message: 'Cloud Run answered 403: denied' },
    ]),
  ),
}

for (const outcome of ['queued', 'sent', 'refused'] as const)
  for (const [runName, run] of Object.entries(runs))
    for (const minutes of [1, 7, 11])
      test(`a ${outcome} request with ${runName === 'none' ? 'no run' : `a ${runName} run`} since it, ${minutes} minutes after the click`, () => {
        const status = upgradeStatusOf({
          request: requestOf(outcome),
          version: '1.3.0',
          observation: observationOf(run),
          now: minutesAfterRequest(minutes),
        })
        expect(status).toEqual(
          run
            ? { state: run.state, ...requested, at: run.at, ...(run.message && { message: run.message }) }
            : (expectedWithoutRun[outcome][minutes] as UpgradeStatus),
        )
      })

test('a request handed over late waits 5 minutes from its hand-over for its run, not from the click', () => {
  const sentLate = { ...requestOf('sent'), sentAt: new Date(minutesAfterRequest(7)).toISOString() }
  const statusAt = (minutes: number) =>
    upgradeStatusOf({
      request: sentLate,
      version: '1.3.0',
      observation: observationOf(null),
      now: minutesAfterRequest(minutes),
    })
  expect(statusAt(9)).toEqual({ state: 'running', ...requested, at: requestedAt })
  expect(statusAt(13)).toEqual({ state: 'failed', ...requested, at: requestedAt, message: unseenRunMessage })
})

test('without a request, or once the server runs the version asked for, the upgrader reports its own last upgrade', () => {
  for (const [request, version] of [
    [undefined, '1.3.0'],
    [requestOf('sent'), '1.4.0'],
    [requestOf('queued'), '1.5.0'],
  ] as const)
    expect(
      upgradeStatusOf({
        request,
        version,
        observation: observationOf(runs.failed ?? null),
        now: minutesAfterRequest(1),
      }),
    ).toEqual(lastUpgrade)
  expect(
    upgradeStatusOf({
      request: requestOf('sent'),
      version: '1.4.0',
      observation: { ...observationOf(null), lastUpgrade: null },
      now: minutesAfterRequest(1),
    }),
  ).toBeNull()
})

test('an upgrade is under way while the status shows one running, or while the upgrader runs one of its own', () => {
  const failed = upgradeStatusOf({
    request: requestOf('refused'),
    version: '1.3.0',
    observation: observationOf(null),
    now: minutesAfterRequest(1),
  })
  expect(isUpgradeUnderWay(failed, observationOf(null))).toBe(false)
  expect(isUpgradeUnderWay(failed, observationOf(null, true))).toBe(true)
  expect(isUpgradeUnderWay({ ...lastUpgrade, state: 'running' }, observationOf(null))).toBe(true)
})
