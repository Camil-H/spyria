import { expect, test } from 'bun:test'
import { runtimeHostId } from '@spyria/kernel'
import {
  abandonedBefore,
  canTransition,
  ensureStepOf,
  failedBringUpOf,
  haltStepOf,
  idleCutoffsAt,
  idleStepOf,
  installFailureOf,
  installFailureReasonOf,
  isTouchDue,
  pauseStepOf,
  placementOf,
  type Runtime,
  type RuntimeState,
  type RuntimeStatus,
  reconciledStateOf,
  removalStepOf,
  runtimeStatusOf,
  sandboxCleanupOf,
  settledAbandonedOf,
  transitioned,
  unknownRuntimeIdsOf,
  watchingHostsSinceOf,
} from './runtime.ts'

const minute = 60_000
const now = Date.parse('2026-10-05T10:00:00Z')
const runtime = (fields: Partial<Runtime> = {}) =>
  ({
    workspaceId: 'workspace-acme',
    id: 'runtime-1',
    chatId: 'chat-1',
    hostId: 'host-1',
    state: 'running',
    failure: null,
    image: 'image',
    agentVersion: null,
    agentProtocolVersion: null,
    lastActiveAt: now,
    createdAt: now,
    stateChangedAt: now,
    ...fields,
  }) as Runtime
const allowedTransitions: Record<RuntimeState, RuntimeState[]> = {
  creating: ['installing', 'running', 'removing', 'failed'],
  starting: ['installing', 'running', 'stopped', 'removing', 'failed'],
  installing: ['running', 'stopped', 'removing', 'failed'],
  running: ['stopping', 'stopped', 'removing', 'failed'],
  stopping: ['stopped', 'removing', 'failed'],
  stopped: ['starting', 'running', 'removing', 'failed'],
  removing: ['removed', 'failed'],
  failed: ['removing', 'removed', 'failed'],
  removed: [],
}
const states = Object.keys(allowedTransitions) as RuntimeState[]

test.each(states)('from %s, only the lifecycle transitions are allowed', (from) => {
  for (const to of states) {
    const isAllowed = allowedTransitions[from].includes(to)
    expect(canTransition(from, to)).toBe(isAllowed)
    if (isAllowed) expect(transitioned(runtime({ state: from }), to, now + 1)).toMatchObject({ state: to })
    else expect(() => transitioned(runtime({ state: from }), to, now)).toThrow(`from ${from} to ${to}`)
  }
})

test('a transition stamps its time and sets or clears the failure', () => {
  const failed = transitioned(runtime({ state: 'creating' }), 'failed', now + 5, 'create_failed')
  expect(failed).toMatchObject({ state: 'failed', failure: 'create_failed', stateChangedAt: now + 5 })
  expect(transitioned(failed, 'removing', now + 6)).toMatchObject({ failure: null, stateChangedAt: now + 6 })
})

test('a failed bring-up fails with its reason on an online host; on an offline one a runtime that ran goes back to stopped there, and a new one fails with no_host to be placed elsewhere; a host found not connected counts as offline without changing the host status it keeps', () => {
  const ran = { agentProtocolVersion: 2 }
  expect(
    failedBringUpOf(runtime({ state: 'starting', hostOnline: true, ...ran }), now + 1, 'start_failed'),
  ).toMatchObject({
    state: 'failed',
    failure: 'start_failed',
  })
  for (const state of ['starting', 'installing'] as const)
    expect(failedBringUpOf(runtime({ state, hostOnline: false, ...ran }), now + 1, 'start_failed')).toMatchObject({
      state: 'stopped',
      failure: null,
      hostId: 'host-1',
    })
  expect(
    failedBringUpOf(runtime({ state: 'starting', hostOnline: true, ...ran }), now + 1, 'start_failed', false),
  ).toMatchObject({ state: 'stopped', failure: null, hostOnline: true })
  expect(failedBringUpOf(runtime({ state: 'creating', hostOnline: false }), now + 1, 'create_failed')).toMatchObject({
    state: 'failed',
    failure: 'no_host',
  })
})

test('ensuring a runtime places a missing one or a retryable failure, starts a stopped one, touches a running one', () => {
  expect(ensureStepOf(undefined)).toBe('place')
  expect(ensureStepOf(runtime({ state: 'removed' }))).toBe('place')
  expect(ensureStepOf(runtime({ state: 'failed', failure: 'no_host' }))).toBe('place')
  expect(ensureStepOf(runtime({ state: 'failed', failure: 'host_out_of_date' }))).toBe('place')
  expect(ensureStepOf(runtime({ state: 'failed', failure: 'no_capacity' }))).toBe('place')
  expect(ensureStepOf(runtime({ state: 'failed', failure: 'outdated' }))).toBe('place')
  for (const failure of ['create_failed', 'start_failed', 'lost'] as const)
    expect(ensureStepOf(runtime({ state: 'failed', failure }))).toBe('none')
  expect(ensureStepOf(runtime({ state: 'stopped' }))).toBe('start')
  expect(ensureStepOf(runtime({ state: 'running' }))).toBe('touch')
  for (const state of ['creating', 'starting', 'stopping', 'removing'] as const)
    expect(ensureStepOf(runtime({ state }))).toBe('none')
})

test('placement picks the least-loaded online host below its cap; with none online it fails as out of date when a host is online but too old, as no host otherwise', () => {
  const host = (hostId: string, running: number, cap = 6, online = true) => ({
    hostId: runtimeHostId(hostId),
    running,
    cap,
    online,
    outOfDate: false,
  })
  const outOfDateHost = (hostId: string) => ({ ...host(hostId, 0, 6, false), outOfDate: true })
  expect(placementOf([])).toEqual({ failure: 'no_host' })
  expect(placementOf([host('offline', 0, 6, false)])).toEqual({ failure: 'no_host' })
  expect(placementOf([host('full', 6), host('offline', 0, 6, false)])).toEqual({ failure: 'no_capacity' })
  expect(placementOf([outOfDateHost('old'), host('offline', 0, 6, false)])).toEqual({ failure: 'host_out_of_date' })
  expect(placementOf([host('full', 6), outOfDateHost('old')])).toEqual({ failure: 'no_capacity' })
  expect(placementOf([host('quiet', 0), outOfDateHost('old')])).toEqual({ hostId: runtimeHostId('quiet') })
  expect(placementOf([host('busy', 3), host('quiet', 1), host('offline', 0, 6, false)])).toEqual({
    hostId: runtimeHostId('quiet'),
  })
  expect(placementOf([host('small', 1, 2), host('large', 2, 14)])).toEqual({ hostId: runtimeHostId('large') })
  expect(placementOf([host('full', 2, 2), host('last-slot', 13, 14)])).toEqual({ hostId: runtimeHostId('last-slot') })
})

test('a runtime idle for more than an hour stops unless its host is offline, a stopped or failed one idle for more than 7 days is removed', () => {
  const idleFor = (state: RuntimeState, milliseconds: number, hostOnline = true) =>
    idleStepOf(runtime({ state, hostOnline, lastActiveAt: now - milliseconds }), now)
  expect(idleFor('running', 60 * minute)).toBeUndefined()
  expect(idleFor('running', 60 * minute + 1)).toBe('stopping')
  expect(idleFor('running', 365 * 24 * 60 * minute, false)).toBeUndefined()
  expect(idleFor('stopped', 7 * 24 * 60 * minute)).toBeUndefined()
  expect(idleFor('stopped', 7 * 24 * 60 * minute + 1)).toBe('removing')
  expect(idleFor('failed', 7 * 24 * 60 * minute)).toBeUndefined()
  expect(idleFor('failed', 7 * 24 * 60 * minute + 1)).toBe('removing')
  for (const state of ['creating', 'starting', 'stopping', 'removing', 'removed'] as const)
    expect(idleFor(state, 365 * 24 * 60 * minute)).toBeUndefined()
})

test('a runtime whose removal failed is tried again once a day, rather than at every sweep', () => {
  const failedRemoval = (sinceFailure: number) =>
    idleStepOf(
      runtime({
        state: 'failed',
        failure: 'remove_failed',
        lastActiveAt: now - 30 * 24 * 60 * minute,
        stateChangedAt: now - sinceFailure,
      }),
      now,
    )
  expect(failedRemoval(5 * minute)).toBeUndefined()
  expect(failedRemoval(24 * 60 * minute)).toBeUndefined()
  expect(failedRemoval(24 * 60 * minute + 1)).toBe('removing')
})

test('the idle cutoffs the sweep locks by are the last activity times past which a runtime stops or is removed', () => {
  const { stopBefore, removeBefore } = idleCutoffsAt(now)
  expect(idleStepOf(runtime({ state: 'running', hostOnline: true, lastActiveAt: stopBefore }), now)).toBeUndefined()
  expect(idleStepOf(runtime({ state: 'running', hostOnline: true, lastActiveAt: stopBefore - 1 }), now)).toBe(
    'stopping',
  )
  expect(idleStepOf(runtime({ state: 'stopped', lastActiveAt: removeBefore }), now)).toBeUndefined()
  expect(idleStepOf(runtime({ state: 'stopped', lastActiveAt: removeBefore - 1 }), now)).toBe('removing')
})

test('a runtime left in a transient state for more than six hours, past every attempt of its job, settles as its last attempt would have', () => {
  const sixHours = 6 * 60 * minute
  const settled = (fields: Partial<Runtime>, changedFor = sixHours + 1) =>
    settledAbandonedOf(runtime({ hostOnline: true, ...fields, stateChangedAt: now - changedFor }), now)
  for (const state of ['creating', 'starting', 'installing'] as const) {
    expect(settled({ state }, sixHours)).toBeUndefined()
    expect(settled({ state })).toMatchObject({ state: 'failed', failure: 'start_failed', stateChangedAt: now })
  }
  expect(settled({ state: 'creating', hostOnline: false })).toMatchObject({ state: 'failed', failure: 'no_host' })
  expect(settled({ state: 'starting', hostOnline: false, agentProtocolVersion: 3 })).toMatchObject({
    state: 'stopped',
    failure: null,
  })
  expect(settled({ state: 'stopping' })).toMatchObject({ state: 'stopped', failure: null })
  expect(settled({ state: 'removing' })).toMatchObject({ state: 'failed', failure: 'remove_failed' })
  for (const state of ['stopping', 'removing'] as const) expect(settled({ state, hostOnline: false })).toBeUndefined()
  for (const state of ['running', 'stopped', 'failed', 'removed'] as const) expect(settled({ state })).toBeUndefined()
})

test('the sweep locks the runtimes whose state changed before the abandoned cutoff', () => {
  const cutoff = abandonedBefore(now)
  expect(settledAbandonedOf(runtime({ state: 'creating', stateChangedAt: cutoff }), now)).toBeUndefined()
  expect(settledAbandonedOf(runtime({ state: 'creating', stateChangedAt: cutoff - 1 }), now)?.state).toBe('failed')
})

test('a runtime on a host is unknown when no runtime has its id or the one that has it was removed', () => {
  const known = [
    runtime({ id: 'runtime-running' as Runtime['id'] }),
    runtime({ id: 'runtime-stopped' as Runtime['id'], state: 'stopped' }),
    runtime({ id: 'runtime-removing' as Runtime['id'], state: 'removing' }),
    runtime({ id: 'runtime-removed' as Runtime['id'], state: 'removed' }),
  ]
  expect(
    unknownRuntimeIdsOf(
      ['runtime-running', 'runtime-stopped', 'runtime-removing', 'runtime-removed', 'runtime-discarded'],
      known,
    ),
  ).toEqual(['runtime-removed', 'runtime-discarded'])
  expect(unknownRuntimeIdsOf([], known)).toEqual([])
})

test('a touch writes at most once a minute, for a running runtime only', () => {
  expect(isTouchDue(runtime({ lastActiveAt: now - minute + 1 }), now)).toBe(false)
  expect(isTouchDue(runtime({ lastActiveAt: now - minute }), now)).toBe(true)
  expect(isTouchDue(runtime({ state: 'stopped', lastActiveAt: now - 10 * minute }), now)).toBe(false)
})

test('removal goes through the host unless the runtime has none or its host is gone', () => {
  expect(removalStepOf(runtime({ state: 'running' }))).toBe('removing')
  expect(removalStepOf(runtime({ state: 'failed', failure: 'create_failed' }))).toBe('removing')
  expect(removalStepOf(runtime({ state: 'failed', failure: 'no_host', hostId: null }))).toBe('removed')
  expect(removalStepOf(runtime({ state: 'failed', failure: 'lost' }))).toBe('removed')
  expect(removalStepOf(runtime({ state: 'removing' }))).toBeUndefined()
  expect(removalStepOf(runtime({ state: 'removed' }))).toBeUndefined()
})

test('reconciliation follows the container for running and stopped rows only', () => {
  expect(reconciledStateOf(runtime({ state: 'running' }), 'missing')).toBe('stopped')
  expect(reconciledStateOf(runtime({ state: 'running' }), 'stopped')).toBe('stopped')
  expect(reconciledStateOf(runtime({ state: 'running' }), 'running')).toBeUndefined()
  expect(reconciledStateOf(runtime({ state: 'stopped' }), 'running')).toBe('running')
  expect(reconciledStateOf(runtime({ state: 'stopped' }), 'missing')).toBeUndefined()
  expect(reconciledStateOf(runtime({ state: 'creating' }), 'running')).toBeUndefined()
})

test.each<[RuntimeState | undefined, boolean, RuntimeStatus]>([
  [undefined, true, 'Not started'],
  ['creating', true, 'Starting…'],
  ['starting', true, 'Starting…'],
  ['running', true, 'Ready'],
  ['stopping', true, 'Sleeping'],
  ['stopped', true, 'Sleeping'],
  ['failed', true, 'Could not start'],
  ['removing', true, 'Could not start'],
  ['removed', true, 'Could not start'],
  ['running', false, 'Host offline'],
  ['stopped', false, 'Host offline'],
  ['stopping', false, 'Host offline'],
  ['removing', false, 'Host offline'],
  ['starting', false, 'Starting…'],
  ['failed', false, 'Could not start'],
])('a %s runtime with its host online %p reads %s', (state, hostOnline, status) => {
  expect(runtimeStatusOf(state && { state, hostOnline })).toBe(status)
})

test('an installing runtime reads Installing with its harness name, and an install failure keeps npm’s reason', () => {
  expect(runtimeStatusOf({ state: 'installing', hostOnline: true }, 'Claude Code')).toBe('Installing Claude Code…')
  expect(runtimeStatusOf({ state: 'installing', hostOnline: true })).toBe('Starting…')
  const failure = installFailureOf('404 Not Found - GET http://registry/@openai%2fcodex')
  expect(runtimeStatusOf({ state: 'failed', hostOnline: true }, 'Codex')).toBe('Could not start')
  expect(installFailureReasonOf(failure)).toBe('404 Not Found - GET http://registry/@openai%2fcodex')
  expect(installFailureReasonOf('start_failed')).toBeUndefined()
})

test.each([
  ['running', 'stop'],
  ['creating', 'remove'],
  ['installing', 'remove'],
  ['starting', 'remove'],
  ['stopping', undefined],
  ['stopped', undefined],
  ['removing', undefined],
  ['removed', undefined],
  ['failed', undefined],
] as const)('halting a %s runtime of a deleted workspace: %s', (state, step) => {
  expect(haltStepOf(runtime({ state }))).toBe(step)
})

test('a bring-up overtaken by a removal removes its container, by a stop or a failure stops it, and leaves it otherwise', () => {
  expect(states.map((state) => [state, sandboxCleanupOf(runtime({ state }))])).toEqual([
    ['creating', undefined],
    ['starting', undefined],
    ['installing', undefined],
    ['running', undefined],
    ['stopping', 'stop'],
    ['stopped', 'stop'],
    ['removing', 'remove'],
    ['failed', 'stop'],
    ['removed', 'remove'],
  ])
})

test.each([
  ['running', 'stop'],
  ['creating', 'remove'],
  ['installing', 'stopped'],
  ['starting', 'stopped'],
  ['stopping', undefined],
  ['stopped', undefined],
  ['removing', undefined],
  ['removed', undefined],
  ['failed', undefined],
] as const)(
  'pausing a %s runtime of a suspended workspace: %s, keeping the files of any runtime that has run',
  (state, step) => {
    expect(pauseStepOf(runtime({ state }))).toBe(step)
  },
)

test('Spyria has watched hosts since the sweeps last ran on time: a sweep more than 15 minutes late, or without a watch, starts watching again', () => {
  const watchingHostsSince = now - 600 * minute
  expect(watchingHostsSinceOf({ watchingHostsSince, dueAt: now - 2 * minute }, now)).toBe(watchingHostsSince)
  expect(watchingHostsSinceOf({ watchingHostsSince, dueAt: now - 15 * minute }, now)).toBe(watchingHostsSince)
  expect(watchingHostsSinceOf({ watchingHostsSince, dueAt: now - 16 * minute }, now)).toBe(now)
  expect(watchingHostsSinceOf({}, now)).toBe(now)
})
