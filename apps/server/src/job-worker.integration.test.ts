import { afterAll, describe, expect, test } from 'bun:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { jobs, sessions } from '@spyria/db/postgres'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'
import type { SandboxProvider } from '@spyria/runtime/server'
import { createAgentBridge } from './agent-bridge/bridge.ts'
import { enqueueSweeps } from './auth/sessions.ts'
import { listFailedJobs, maximumJobAttempts, retryFailedJobs, startJobWorker } from './job-worker.ts'
import { acme, alice, bob, captureLogs, globex, waitFor } from './testing/testing.ts'

const testDatabase = await createTestDatabase()
const { database } = testDatabase
afterAll(() => testDatabase.drop(), databaseDropTimeoutMilliseconds)

const missingMessageError = 'Message message-missing was not found'
const agentBridge = createAgentBridge({
  sandboxProvider: {} as SandboxProvider,
  llm: { model: 'openai/fake' },
})
const startWorker = (options: Parameters<typeof startJobWorker>[1] = {}) =>
  startJobWorker(database, { pollIntervalMilliseconds: 5, ...options, agentBridge })

const jobRow = async (id: string) => (await database.select().from(jobs)).find((job) => job.id === id)
const sweepsOf = async (workspaceId: string) =>
  (await database.select().from(jobs)).filter((job) => job.type === 'sessions.sweep' && job.workspaceId === workspaceId)
const addAgentPromptJob = (id: string, promptId: string, fields: Partial<typeof jobs.$inferInsert> = {}) =>
  database.insert(jobs).values({
    workspaceId: acme,
    id,
    type: 'agent.prompt',
    payload: { messageId: promptId },
    runAt: new Date(),
    attempts: 0,
    state: 'queued',
    ...fields,
  })
const addDeadJob = (id: string, promptId: string) =>
  addAgentPromptJob(id, promptId, {
    attempts: maximumJobAttempts,
    state: 'failed',
    lastError: 'Earlier failure',
    finishedAt: new Date(),
  })
const deleteDeadJobs = () => database.$client`delete from jobs where state = 'failed'`
const repliesTo = async (messageId: string) =>
  (await database.query.messages.findMany()).filter((message) => message.replyToId === messageId)

describe('dead jobs', () => {
  test('a throwing job is retried with a growing delay, then dead after 5 attempts with its last error', async () => {
    await addAgentPromptJob('job-broken', 'message-missing')
    const logged = captureLogs()
    const startedAt = Date.now()
    const worker = startWorker({ retryDelayMilliseconds: 60 })
    await waitFor(async () => ((await jobRow('job-broken'))?.attempts ?? 0) >= 1)
    expect(await jobRow('job-broken')).toMatchObject({ state: 'queued', lastError: missingMessageError })
    expect((await jobRow('job-broken'))?.runAt.getTime()).toBeGreaterThan(startedAt)
    await waitFor(async () => (await jobRow('job-broken'))?.state === 'failed')
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(60 * (1 + 2 + 3 + 4))
    await worker.stop()
    expect(await jobRow('job-broken')).toMatchObject({
      attempts: maximumJobAttempts,
      state: 'failed',
      lastError: missingMessageError,
    })
    expect((await jobRow('job-broken'))?.finishedAt?.getTime()).toBeGreaterThan(startedAt)
    logged.restore()
    const brokenJobErrors = logged.events.filter(
      ({ severity, attributes }) => severity === 'ERROR' && attributes?.['job.id'] === 'job-broken',
    )
    expect(brokenJobErrors).toHaveLength(1)
  })

  test('jobs:failed lists the dead jobs and jobs:retry requeues one, which then succeeds', async () => {
    await deleteDeadJobs()
    await addDeadJob('job-dead-1', 'message-welcome-1')
    await addDeadJob('job-dead-2', 'message-welcome-2')
    expect(
      (await listFailedJobs(database)).toSorted((first, second) => first.id.localeCompare(second.id)),
    ).toMatchObject([
      { workspaceId: acme, id: 'job-dead-1', type: 'agent.prompt', attempts: 5, lastError: 'Earlier failure' },
      { workspaceId: acme, id: 'job-dead-2', type: 'agent.prompt', attempts: 5, lastError: 'Earlier failure' },
    ])
    expect((await listFailedJobs(database))[0]?.failedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)

    expect(await retryFailedJobs(database, 'job-dead-1')).toEqual({ requeued: ['job-dead-1'], dropped: [] })
    expect(await jobRow('job-dead-1')).toMatchObject({ state: 'queued', attempts: 0, finishedAt: null })
    expect(await jobRow('job-dead-2')).toMatchObject({ state: 'failed' })
    const worker = startWorker()
    await waitFor(async () => (await jobRow('job-dead-1'))?.state === 'done')
    await worker.stop()
    expect(await jobRow('job-dead-1')).toMatchObject({ state: 'done', attempts: 1 })
    expect(await repliesTo('message-welcome-1')).toEqual([])
    expect((await listFailedJobs(database)).map((job) => job.id)).toEqual(['job-dead-2'])
  })

  test('jobs:retry --all requeues every dead job', async () => {
    await deleteDeadJobs()
    await addDeadJob('job-dead-all-1', 'message-missing')
    await addDeadJob('job-dead-all-2', 'message-missing')
    try {
      expect((await retryFailedJobs(database, 'all')).requeued.toSorted()).toEqual(['job-dead-all-1', 'job-dead-all-2'])
      for (const id of ['job-dead-all-1', 'job-dead-all-2'])
        expect(await jobRow(id)).toMatchObject({ state: 'queued', attempts: 0, finishedAt: null })
      expect(await retryFailedJobs(database, 'job-unknown')).toEqual({ requeued: [], dropped: [] })
    } finally {
      await database.$client`delete from jobs where id in ('job-dead-all-1', 'job-dead-all-2')`
    }
  })
})

describe('a job longer than its lease', () => {
  test('keeps its lease while it runs, past the time it is warned about, so a second worker never claims it again', async () => {
    let removals = 0
    const sandboxProvider = {
      remove: async () => {
        removals++
        await sleep(1200)
      },
    } as unknown as SandboxProvider
    await addAgentPromptJob('job-long', 'unused', {
      type: 'runtime.discard',
      payload: { runtimeId: 'runtime-long', hostId: 'host-long' },
    })
    const logged = captureLogs()
    const workers = [1, 2].map(() =>
      startWorker({ sandboxProvider, leaseMilliseconds: 300, longRunWarningMilliseconds: 400 }),
    )
    await waitFor(async () => (await jobRow('job-long'))?.state === 'done')
    await Promise.all(workers.map((worker) => worker.stop()))
    logged.restore()
    expect(removals).toBe(1)
    expect(
      logged.events.filter(
        (logEvent) => logEvent.event === 'job.running_long' && logEvent.attributes?.['job.id'] === 'job-long',
      ),
    ).toHaveLength(1)
    expect(await jobRow('job-long')).toMatchObject({ state: 'done', attempts: 1 })
    expect((await jobRow('job-long'))?.finishedAt).toBeInstanceOf(Date)
  })
})

describe('a job whose worker stopped while running it', () => {
  const abandoned = {
    state: 'running' as const,
    runAt: new Date(Date.now() - 1000),
    claimedAt: new Date(Date.now() - 60_000),
  }
  const errorsOf = (events: ReturnType<typeof captureLogs>['events'], jobId: string) =>
    events.filter(({ severity, attributes }) => severity === 'ERROR' && attributes?.['job.id'] === jobId)

  test('fails once its last attempt stopped the server, instead of being taken over again', async () => {
    await addAgentPromptJob('job-crashing', 'message-missing', { ...abandoned, attempts: maximumJobAttempts - 1 })
    const logged = captureLogs()
    const worker = startWorker()
    await waitFor(async () => (await jobRow('job-crashing'))?.state === 'failed')
    await sleep(50)
    await worker.stop()
    logged.restore()
    expect(await jobRow('job-crashing')).toMatchObject({
      attempts: maximumJobAttempts,
      lastError: 'The server stopped while running this job',
    })
    expect(errorsOf(logged.events, 'job-crashing')).toHaveLength(1)
    await database.$client`delete from jobs where id = 'job-crashing'`
  })

  test('a sweep taken over after scheduling its next run fails without a retry when it throws again, leaving the next run queued', async () => {
    await database.$client`
      insert into audit_settings (workspace_id, retention_days) values (${globex}, 30)
      on conflict (workspace_id) do update set retention_days = excluded.retention_days`
    await database.$client.unsafe(
      `create function refuse_audit_sweep() returns trigger language plpgsql
       as $$ begin raise exception 'The audit sweep is refused'; end $$`,
    )
    await database.$client.unsafe(
      `create trigger refuse_audit_sweep before delete on workspace_events
       for each statement execute function refuse_audit_sweep()`,
    )
    try {
      await addAgentPromptJob('job-audit-sweep-taken-over', 'unused', {
        ...abandoned,
        workspaceId: globex,
        type: 'audit.sweep',
        payload: {},
        attempts: 0,
      })
      await addAgentPromptJob('job-audit-sweep-next', 'unused', {
        workspaceId: globex,
        type: 'audit.sweep',
        payload: {},
        runAt: new Date(Date.now() + 60 * 60_000),
      })
      const logged = captureLogs()
      const worker = startWorker()
      await waitFor(async () => (await jobRow('job-audit-sweep-taken-over'))?.state === 'failed')
      await worker.stop()
      logged.restore()
      expect(logged.events.filter(({ event }) => event === 'job.record_failed')).toEqual([])
      expect(await jobRow('job-audit-sweep-taken-over')).toMatchObject({
        attempts: 2,
        lastError: expect.stringContaining('P0001'),
      })
      expect(await jobRow('job-audit-sweep-next')).toMatchObject({ state: 'queued', attempts: 0 })
    } finally {
      await database.$client.unsafe('drop trigger refuse_audit_sweep on workspace_events')
      await database.$client.unsafe('drop function refuse_audit_sweep')
      await database.$client`delete from audit_settings where workspace_id = ${globex}`
      await database.$client`delete from jobs where workspace_id = ${globex} and type = 'audit.sweep'`
    }
  })
})

test('a queued job wakes an idle worker at once instead of waiting for its next poll', async () => {
  const sandboxProvider = { remove: async () => {} } as unknown as SandboxProvider
  const worker = startWorker({ sandboxProvider, pollIntervalMilliseconds: 60_000 })
  await worker.whenListening()
  await sleep(100)
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state) values
      (${acme}, 'job-woken', 'runtime.discard', '{"runtimeId": "runtime-woken", "hostId": "host-woken"}', now(), 0, 'queued')`
  await waitFor(async () => (await jobRow('job-woken'))?.state === 'done', 2_000)
  await worker.stop()
})

test('a job waits while another job with its serial key runs, and is claimed once that one is no longer running', async () => {
  const sandboxProvider = { remove: async () => {} } as unknown as SandboxProvider
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, serial_key, claimed_at) values
      (${acme}, 'job-serial-running', 'runtime.discard', '{"runtimeId": "runtime-serial", "hostId": "host-serial"}',
        now() + interval '1 hour', 1, 'running', 'serial-one', now()),
      (${acme}, 'job-serial-queued', 'runtime.discard', '{"runtimeId": "runtime-serial", "hostId": "host-serial"}',
        now(), 0, 'queued', 'serial-one', null)`
  const worker = startWorker({ sandboxProvider })
  await sleep(200)
  expect(await jobRow('job-serial-queued')).toMatchObject({ state: 'queued', attempts: 0 })
  await database.$client`update jobs set state = 'done', finished_at = now() where id = 'job-serial-running'`
  await waitFor(async () => (await jobRow('job-serial-queued'))?.state === 'done', 2_000)
  await worker.stop()
})

test('a workspace with a job running waits behind a workspace with none, even when its own job was queued first', async () => {
  const removed: string[] = []
  const sandboxProvider = {
    remove: async ({ runtimeId }: { runtimeId: string }) => {
      removed.push(runtimeId)
    },
  } as unknown as SandboxProvider
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, claimed_at) values
      (${acme}, 'job-busy-running', 'runtime.discard', '{"runtimeId": "runtime-busy", "hostId": "host-busy"}',
        now() + interval '1 hour', 1, 'running', now()),
      (${acme}, 'job-busy-queued', 'runtime.discard', '{"runtimeId": "runtime-acme", "hostId": "host-busy"}',
        now() - interval '1 minute', 0, 'queued', null),
      (${globex}, 'job-idle-queued', 'runtime.discard', '{"runtimeId": "runtime-globex", "hostId": "host-idle"}',
        now(), 0, 'queued', null)`
  const worker = startWorker({ sandboxProvider, concurrency: 1 })
  await waitFor(async () => (await jobRow('job-busy-queued'))?.state === 'done', 2_000)
  await worker.stop()
  expect(removed).toEqual(['runtime-globex', 'runtime-acme'])
  await database.$client`delete from jobs where id in ('job-busy-running', 'job-busy-queued', 'job-idle-queued')`
})

test('a second job queued under the serial key of a queued job is dropped, and a failing job whose key has a newer queued job ends at once, keeping its error, since the newer one redoes it', async () => {
  const discardPayload = JSON.stringify({ runtimeId: 'runtime-serial-two', hostId: 'host-serial-two' })
  const queueUnderKey = (id: string, runAt: string) =>
    database.$client`
      insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, serial_key) values
        (${acme}, ${id}, 'runtime.discard', ${discardPayload}::jsonb, ${runAt}::timestamptz, 0, 'queued', 'serial-two')
      on conflict do nothing`
  await queueUnderKey('job-serial-failing', 'now')
  await queueUnderKey('job-serial-dropped', 'now')
  expect(await jobRow('job-serial-dropped')).toBeUndefined()
  let failRemoval = () => {}
  const removalFailed = new Promise<void>((resolve) => {
    failRemoval = resolve
  })
  const sandboxProvider = {
    remove: async () => {
      await removalFailed
      throw new Error('The host refused the removal')
    },
  } as unknown as SandboxProvider
  const logged = captureLogs()
  const worker = startWorker({ sandboxProvider, retryDelayMilliseconds: 60_000 })
  try {
    await waitFor(async () => (await jobRow('job-serial-failing'))?.state === 'running', 2_000)
    await queueUnderKey('job-serial-next', '2999-01-01')
    expect(await jobRow('job-serial-next')).toMatchObject({ state: 'queued' })
    failRemoval()
    await waitFor(async () => (await jobRow('job-serial-failing'))?.state !== 'running', 2_000)
    expect(await jobRow('job-serial-failing')).toMatchObject({
      state: 'done',
      attempts: 1,
      lastError: 'Error',
    })
    await waitFor(() => logged.events.some(({ attributes }) => attributes?.['job.id'] === 'job-serial-failing'))
    expect(logged.events.find(({ attributes }) => attributes?.['job.id'] === 'job-serial-failing')).toMatchObject({
      severity: 'WARN',
      attributes: { 'job.outcome': 'superseded' },
    })
  } finally {
    failRemoval()
    await worker.stop()
    logged.restore()
    await database.$client`delete from jobs where serial_key = 'serial-two'`
  }
})

test('jobs:retry drops a dead job whose serial key already has a newer job waiting, and requeues one whose key has none', async () => {
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, serial_key, finished_at) values
      (${acme}, 'job-key-waiting-dead', 'runtime.discard', '{}', now(), 5, 'failed', 'serial-waiting', now()),
      (${acme}, 'job-key-waiting-next', 'runtime.discard', '{}', '2999-01-01', 0, 'queued', 'serial-waiting', null),
      (${acme}, 'job-key-alone-dead', 'runtime.discard', '{}', '2999-01-01', 5, 'failed', 'serial-alone', now())`
  try {
    expect(await retryFailedJobs(database, 'job-key-waiting-dead')).toEqual({
      requeued: [],
      dropped: ['job-key-waiting-dead'],
    })
    expect(await jobRow('job-key-waiting-dead')).toBeUndefined()
    expect(await retryFailedJobs(database, 'job-key-alone-dead')).toEqual({
      requeued: ['job-key-alone-dead'],
      dropped: [],
    })
    expect(await jobRow('job-key-alone-dead')).toMatchObject({ state: 'queued', attempts: 0 })
  } finally {
    await database.$client`delete from jobs where serial_key in ('serial-waiting', 'serial-alone')`
  }
})

test('the session sweep runs without a log line, deletes only expired sessions, done jobs older than a day and webhook deliveries older than a week, then reschedules itself once, a day later', async () => {
  await database.$client`
    insert into sessions (workspace_id, id, user_id, created_at, expires_at) values
      (${acme}, 'session-expired', ${alice}, now() - interval '8 days', now() - interval '1 day'),
      (${acme}, 'session-just-expired', ${bob}, now() - interval '7 days', now() - interval '1 second'),
      (${acme}, 'session-live', ${bob}, now(), now() + interval '7 days'),
      (${globex}, 'session-expired-in-globex', ${alice}, now() - interval '8 days', now() - interval '1 day'),
      (${globex}, 'session-live-in-globex', ${alice}, now(), now() + interval '1 hour')`
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, finished_at) values
      (${acme}, 'job-done-old', 'agent.prompt', '{}', now() - interval '26 hours', 1, 'done', now() - interval '25 hours'),
      (${acme}, 'job-done-recent', 'agent.prompt', '{}', now() - interval '26 hours', 1, 'done', now() - interval '23 hours'),
      (${acme}, 'job-failed-old', 'agent.prompt', '{}', now() - interval '26 hours', 5, 'failed', now() - interval '25 hours'),
      (${globex}, 'job-done-old-in-globex', 'agent.prompt', '{}', now() - interval '26 hours', 1, 'done', now() - interval '25 hours')`
  await database.$client`
    insert into github_apps (workspace_id, app_id, client_id, encrypted_client_secret, encrypted_private_key,
      encrypted_webhook_secret, updated_at)
    values (${acme}, '1', 'client', 'secret', 'key', 'webhook', now())`
  await database.$client`
    insert into github_webhook_deliveries (workspace_id, delivery_id, received_at) values
      (${acme}, 'delivery-old', now() - interval '8 days'), (${acme}, 'delivery-recent', now() - interval '6 days')`
  await Promise.all([enqueueSweeps(database), enqueueSweeps(database)])
  for (const workspaceId of [acme, globex])
    expect(await sweepsOf(workspaceId)).toMatchObject([{ state: 'queued', attempts: 0, payload: {} }])

  const logged = captureLogs()
  const worker = startJobWorker(database, { pollIntervalMilliseconds: 5 })
  await waitFor(async () =>
    (await Promise.all([acme, globex].map(sweepsOf))).every((sweeps) => sweeps.some((job) => job.state === 'done')),
  )
  await sleep(100)
  await worker.stop()
  logged.restore()
  expect(logged.events.filter(({ event }) => event === 'job.run')).toEqual([])
  expect((await database.select().from(sessions)).map((session) => session.id).toSorted()).toEqual([
    'session-live',
    'session-live-in-globex',
  ])
  const keptJobIds = (await database.select().from(jobs)).map((job) => job.id)
  expect(keptJobIds).toEqual(expect.arrayContaining(['job-done-recent', 'job-failed-old']))
  expect(keptJobIds).not.toEqual(expect.arrayContaining(['job-done-old']))
  expect(keptJobIds).not.toEqual(expect.arrayContaining(['job-done-old-in-globex']))
  expect(
    (await database.$client`select delivery_id from github_webhook_deliveries`).map((row) => row.delivery_id),
  ).toEqual(['delivery-recent'])
  const oneDayLater = Date.now() + 24 * 60 * 60 * 1000
  for (const workspaceId of [acme, globex]) {
    const sweeps = await sweepsOf(workspaceId)
    expect(sweeps.map((job) => job.state).toSorted()).toEqual(['done', 'queued'])
    const nextSweep = sweeps.find((job) => job.state === 'queued')
    expect(Math.abs((nextSweep?.runAt.getTime() ?? 0) - oneDayLater)).toBeLessThan(60 * 1000)
  }

  await enqueueSweeps(database)
  for (const workspaceId of [acme, globex])
    expect((await sweepsOf(workspaceId)).filter((job) => job.state === 'queued')).toHaveLength(1)
})

test('jobs:retry drops a dead history retention run already scheduled again, and still requeues the other dead jobs', async () => {
  await deleteDeadJobs()
  await database.$client`delete from jobs where workspace_id = ${globex} and type = 'history.retention'`
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, finished_at) values
      (${globex}, 'job-next-history-run', 'history.retention', '{}', now() + interval '1 hour', 0, 'queued', null),
      (${globex}, 'job-dead-history-run', 'history.retention', '{}', now(), 5, 'failed', now() - interval '2 hours')`
  await addDeadJob('job-dead-prompt-beside-history', 'message-missing')

  expect(await retryFailedJobs(database, 'all')).toEqual({
    requeued: ['job-dead-prompt-beside-history'],
    dropped: ['job-dead-history-run'],
  })
  expect(
    (await database.select().from(jobs))
      .filter((job) => job.workspaceId === globex && job.type === 'history.retention')
      .map(({ id, state }) => ({ id, state })),
  ).toEqual([{ id: 'job-next-history-run', state: 'queued' }])
  await database.$client`delete from jobs where id = 'job-dead-prompt-beside-history'`
})

test('jobs:retry drops a dead sweep already scheduled or superseded by a later failure, and a sweep that failed within the hour is not scheduled again', async () => {
  const runtimeSweepsOfGlobex = async () =>
    (await database.select().from(jobs))
      .filter((job) => job.workspaceId === globex && job.type === 'runtime.sweep')
      .map(({ id, state }) => ({ id, state }))
      .toSorted((first, second) => first.id.localeCompare(second.id))
  await deleteDeadJobs()
  await database.$client`delete from jobs where workspace_id = ${globex} and type = 'runtime.sweep'`
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, finished_at) values
      (${globex}, 'job-next-runtime-sweep', 'runtime.sweep', '{}', now() + interval '5 minutes', 0, 'queued', null),
      (${globex}, 'job-dead-runtime-sweep-1', 'runtime.sweep', '{}', now(), 5, 'failed', now() - interval '3 hours')`
  expect(await retryFailedJobs(database, 'job-dead-runtime-sweep-1')).toEqual({
    requeued: [],
    dropped: ['job-dead-runtime-sweep-1'],
  })
  expect(await runtimeSweepsOfGlobex()).toEqual([{ id: 'job-next-runtime-sweep', state: 'queued' }])

  await database.$client`delete from jobs where workspace_id = ${globex} and type = 'runtime.sweep'`
  await database.$client`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, finished_at) values
      (${globex}, 'job-dead-runtime-sweep-2', 'runtime.sweep', '{}', now(), 5, 'failed', now() - interval '3 hours'),
      (${globex}, 'job-dead-runtime-sweep-3', 'runtime.sweep', '{}', now(), 5, 'failed', now())`
  await enqueueSweeps(database, globex)
  expect((await runtimeSweepsOfGlobex()).map((job) => job.state)).toEqual(['failed', 'failed'])
  const { requeued, dropped } = await retryFailedJobs(database, 'all')
  expect(requeued).toEqual(['job-dead-runtime-sweep-3'])
  expect(dropped).toEqual(['job-dead-runtime-sweep-2'])
  expect(await runtimeSweepsOfGlobex()).toEqual([{ id: 'job-dead-runtime-sweep-3', state: 'queued' }])

  await database.$client`
    update jobs set state = 'failed', finished_at = now() - interval '2 hours' where id = 'job-dead-runtime-sweep-3'`
  await enqueueSweeps(database, globex)
  expect((await runtimeSweepsOfGlobex()).map((job) => job.state).toSorted()).toEqual(['failed', 'queued'])
})
