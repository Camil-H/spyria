import { afterAll, beforeEach, expect, test } from 'bun:test'
import { createApp } from '../app.ts'
import {
  acme,
  alice,
  aliceInAcme,
  bobInAcme,
  openSharedTestApp,
  sessionTokenOf,
  testAuthSettings,
} from '../testing/testing.ts'
import { createCloudUpgrader } from './cloud-upgrader.ts'
import { createComposeUpgrader } from './compose-upgrader.ts'
import { createReleaseCheck } from './release-check.ts'
import { createUpgradeJobs } from './upgrade-jobs.ts'
import { upgradeJobType } from './upgrade-requests.ts'
import { notHandedOverMessage } from './upgrade-status.ts'
import type { Upgrader } from './upgrader.ts'

const { database } = await openSharedTestApp()
const updaterToken = 'u'.repeat(64)
let latestTag = 'v1.4.0'
let updaterRefusal: { status: number; body: object } | undefined
let upgradeRequests: unknown[] = []
let isAvailable = true
const lastComposeUpgrade = {
  state: 'failed',
  from: '1.3.0',
  to: '1.3.5',
  message: 'Pulling failed',
  at: '2026-12-01T00:00:00Z',
}
let updaterUpgrade: object = lastComposeUpgrade
const github = Bun.serve({
  port: 0,
  fetch: (request) =>
    new URL(request.url).pathname === '/repos/Camil-H/spyria/releases/latest'
      ? Response.json({ tag_name: latestTag })
      : new Response('not found', { status: 404 }),
})
const updater = Bun.serve({
  port: 0,
  fetch: async (request) => {
    if (request.headers.get('authorization') !== `Bearer ${updaterToken}`) return new Response(null, { status: 401 })
    const { pathname } = new URL(request.url)
    if (pathname === '/status')
      return Response.json({
        version: '1.3.0',
        isAvailable,
        upgrade: updaterUpgrade,
      })
    upgradeRequests.push(await request.json())
    return updaterRefusal
      ? Response.json(updaterRefusal.body, { status: updaterRefusal.status })
      : new Response(null, { status: 202 })
  },
})
const composeUpgrader = createComposeUpgrader({ url: updater.url.origin, token: updaterToken })
const appWith = (options: Partial<Parameters<typeof createApp>[0]> = {}) =>
  createApp({
    database,
    ...testAuthSettings,
    version: '1.3.0',
    releaseCheck: createReleaseCheck({ githubApi: github.url.origin }),
    upgrader: composeUpgrader,
    offersUpgrades: true,
    ...options,
  })
const app = appWith()
afterAll(() => {
  void github.stop(true)
  void updater.stop(true)
})
beforeEach(async () => {
  await database.$client`delete from spyria_upgrade_requests`
  await database.$client`delete from jobs where type = ${upgradeJobType}`
  latestTag = 'v1.4.0'
  updaterRefusal = undefined
  upgradeRequests = []
  isAvailable = true
  updaterUpgrade = lastComposeUpgrade
})

type Member = { workspaceId: string; userId: string }
const asked = async (member: Member, method: 'GET' | 'POST', path: string, body?: object, on = app) => {
  const response = await on.request(path, {
    method,
    headers: {
      authorization: `Bearer ${await sessionTokenOf(database, member.workspaceId, member.userId)}`,
      'content-type': 'application/json',
    },
    body: body && JSON.stringify(body),
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const queuedUpgradeJobs = () =>
  database.$client<{ id: string; payload: object }[]>`
    select id, payload from jobs where workspace_id = ${acme} and type = ${upgradeJobType} and state = 'queued'`
const runUpgradeJob = (upgrader: Upgrader, payload: object, isLastAttempt = false) =>
  createUpgradeJobs(database, upgrader)[upgradeJobType]({ payload, isLastAttempt })
const runUpgradeJobs = async (upgrader: Upgrader, { isLastAttempt = false } = {}) => {
  const payloads: object[] = []
  for (const { id, payload } of await queuedUpgradeJobs()) {
    await runUpgradeJob(upgrader, payload, isLastAttempt)
    await database.$client`update jobs set state = 'done' where workspace_id = ${acme} and id = ${id}`
    payloads.push(payload)
  }
  return payloads
}
const upgradeEvents = () =>
  database.$client<{ actor_id: string; payload: object }[]>`
    select actor_id, payload from workspace_events where workspace_id = ${acme} and type = 'spyria.upgrade_started'`

test('an admin sees the version running, the newer release with what changed, and the last upgrade the updater reports', async () => {
  expect(await asked(aliceInAcme, 'GET', '/api/spyria-version')).toEqual({
    status: 200,
    body: {
      version: '1.3.0',
      latest: { version: '1.4.0', notesUrl: 'https://github.com/Camil-H/spyria/releases/tag/v1.4.0' },
      isUpgradeAvailable: true,
      upgrader: 'compose',
      upgrade: { state: 'failed', from: '1.3.0', to: '1.3.5', message: 'Pulling failed', at: '2026-12-01T00:00:00Z' },
    },
  })
})

test('a release that is not newer is not offered, and without an updater or a release check the page still answers', async () => {
  latestTag = 'v1.3.0'
  const sameRelease = await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, appWith())
  expect(sameRelease.body).toMatchObject({ isUpgradeAvailable: false, latest: { version: '1.3.0' } })
  const bare = await asked(
    aliceInAcme,
    'GET',
    '/api/spyria-version',
    undefined,
    appWith({ releaseCheck: undefined, upgrader: undefined }),
  )
  expect(bare.body).toEqual({
    version: '1.3.0',
    latest: null,
    isUpgradeAvailable: false,
    upgrader: null,
    upgrade: null,
  })
})

test('a member who is not an admin sees only the version running, neither the newer release nor the last upgrade, and starts no upgrade', async () => {
  expect(await asked(bobInAcme, 'GET', '/api/spyria-version')).toEqual({
    status: 200,
    body: { version: '1.3.0', latest: null, isUpgradeAvailable: false, upgrader: null, upgrade: null },
  })
  expect(await asked(bobInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' })).toMatchObject({
    status: 403,
    body: { error: 'not_workspace_admin' },
  })
  expect(upgradeRequests).toEqual([])
})

const newAcmeMember = async (role: string) => {
  const userId = `member-${crypto.randomUUID()}`
  await database.$client`insert into users (id, email) values (${userId}, ${`${userId}@example.com`})`
  await database.$client`
    insert into memberships (workspace_id, user_id, role, display_name) values (${acme}, ${userId}, ${role}, 'Dana')`
  return { workspaceId: acme, userId }
}

test('a member whose role grants no permission still sees the version running, and only it', async () => {
  const role = `no-permission-${crypto.randomUUID()}`
  await database.$client`
    insert into workspace_roles (workspace_id, id, name, built_in) values (${acme}, ${role}, 'Reader', false)`
  expect(await asked(await newAcmeMember(role), 'GET', '/api/spyria-version')).toEqual({
    status: 200,
    body: { version: '1.3.0', latest: null, isUpgradeAvailable: false, upgrader: null, upgrade: null },
  })
})

test('a member removed after signing in is refused the version', async () => {
  const dana = await newAcmeMember('member')
  const authorization = `Bearer ${await sessionTokenOf(database, acme, dana.userId)}`
  await database.$client`
    update memberships set removed_at = now() where workspace_id = ${acme} and user_id = ${dana.userId}`
  const response = await app.request('/api/spyria-version', { headers: { authorization } })
  expect(response.status).toBe(401)
  expect(JSON.stringify(await response.json())).not.toContain('1.3.0')
})

test('As an admin, I start an upgrade to a newer release: it is queued with the audit event of who did it from which version to which, then the updater is asked', async () => {
  const before = (await upgradeEvents()).length
  expect(await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' })).toEqual({
    status: 202,
    body: null,
  })
  expect(upgradeRequests).toEqual([])
  const events = await upgradeEvents()
  expect(events).toHaveLength(before + 1)
  expect(events.at(-1)).toEqual({ actor_id: alice, payload: { from: '1.3.0', to: '1.4.0' } })
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version')).body).toMatchObject({
    upgrade: { state: 'running', from: '1.3.0', to: '1.4.0' },
  })
  await runUpgradeJobs(composeUpgrader)
  expect(upgradeRequests).toEqual([{ version: '1.4.0' }])
  expect([...(await upgradeRequestsRecorded())]).toEqual([
    { version: '1.4.0', from_version: '1.3.0', outcome: 'sent', refusal: null },
  ])
})

test('an upgrade to the same, an older or a non-release version is refused before the updater is asked, and nothing is audited', async () => {
  const before = (await upgradeEvents()).length
  for (const version of ['1.3.0', '1.2.0', '1.4.0-rc.1', 'latest', undefined])
    expect(await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version })).toMatchObject({
      status: 409,
      body: { error: 'upgrade_refused', message: 'Spyria runs 1.3.0: it upgrades only to a newer release' },
    })
  expect(upgradeRequests).toEqual([])
  expect(await upgradeEvents()).toHaveLength(before)
})

test('an upgrade to a newer version that is not the latest release, or while the latest release is unknown, is refused before the updater is asked, and nothing is audited', async () => {
  const before = (await upgradeEvents()).length
  expect(await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '99.0.0' })).toMatchObject({
    status: 409,
    body: { error: 'upgrade_refused', message: 'Spyria upgrades only to its latest release, 1.4.0' },
  })
  expect(
    await asked(
      aliceInAcme,
      'POST',
      '/api/spyria-version/upgrade',
      { version: '1.4.0' },
      appWith({ releaseCheck: undefined }),
    ),
  ).toMatchObject({
    status: 409,
    body: {
      error: 'upgrade_refused',
      message:
        'This Spyria does not check for new releases, so it upgrades only with spyria upgrade, or spyria setup --cloud, on the machine that installed it',
    },
  })
  expect(upgradeRequests).toEqual([])
  expect(await upgradeEvents()).toHaveLength(before)
})

test('the refusal of the updater reaches the admin on the version page, and a missing or silent updater refuses the click with nothing recorded', async () => {
  updaterRefusal = { status: 409, body: { error: 'signature_not_verified', message: 'The image is not signed' } }
  expect((await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' })).status).toBe(202)
  await runUpgradeJobs(composeUpgrader)
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version')).body).toMatchObject({
    upgrade: { state: 'failed', from: '1.3.0', to: '1.4.0', message: 'The image is not signed' },
  })
  await database.$client`delete from spyria_upgrade_requests`
  const before = (await upgradeEvents()).length
  const withoutUpdater = appWith({ upgrader: undefined })
  expect(
    await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, withoutUpdater),
  ).toMatchObject({ status: 409, body: { error: 'upgrades_unavailable' } })
  isAvailable = false
  expect(await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' })).toMatchObject({
    status: 409,
    body: { error: 'upgrades_unavailable' },
  })
  const unreachable = appWith({ upgrader: createComposeUpgrader({ url: 'http://127.0.0.1:9', token: updaterToken }) })
  expect(
    await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, unreachable),
  ).toMatchObject({
    status: 502,
    body: { error: 'upgrader_unreachable' },
  })
  expect(await upgradeEvents()).toHaveLength(before)
  expect([...(await upgradeRequestsRecorded())]).toEqual([])
  expect([...(await queuedUpgradeJobs())]).toEqual([])
})

test('an updater that cannot upgrade this install, like a manual install, or that does not answer offers no upgrade button', async () => {
  isAvailable = false
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version')).body).toMatchObject({
    upgrader: null,
    isUpgradeAvailable: true,
  })
  const unreachable = appWith({ upgrader: createComposeUpgrader({ url: 'http://127.0.0.1:9', token: updaterToken }) })
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, unreachable)).body).toMatchObject({
    upgrader: null,
    upgrade: null,
  })
})

const gcpJob = { cloud: 'gcp', project: 'acme', region: 'europe-west1', job: 'spyria-upgrade' } as const
const gcpCloud = ({ runAnswer = () => Response.json({}) }: { runAnswer?: () => Response | Promise<Response> } = {}) => {
  const runs: string[] = []
  let executions: object[] = []
  const fetchWith = async (url: string) => {
    if (url.startsWith('http://metadata.google.internal')) return Response.json({ access_token: 'gcp-token' })
    if (url.includes('/executions')) return Response.json({ executions })
    runs.push(url)
    return runAnswer()
  }
  const upgrader = createCloudUpgrader(gcpJob, { fetchWith, environment: {} })
  return { upgrader, runs, setExecutions: (next: object[]) => (executions = next) }
}
const upgradeRequestsRecorded = () =>
  database.$client<{ version: string; from_version: string; outcome: string; refusal: string | null }[]>`
    select version, from_version, outcome, refusal from spyria_upgrade_requests`

test('As an admin, I start a cloud upgrade: two clicks queue one request with its audit event, the cloud is asked once even when the job runs again, and the page follows the job', async () => {
  const before = (await upgradeEvents()).length
  const cloud = gcpCloud()
  const onCloud = appWith({ upgrader: cloud.upgrader })
  const [first, second] = await Promise.all(
    [1, 2].map(() => asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)),
  )
  expect([first?.status, second?.status].toSorted()).toEqual([202, 409])
  expect([first, second].find((answer) => answer?.status === 409)?.body).toMatchObject({
    error: 'upgrade_refused',
    message: 'An upgrade of Spyria is already running',
  })
  expect(await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)).toMatchObject({
    status: 409,
    body: { message: 'An upgrade of Spyria is already running' },
  })
  expect(cloud.runs).toHaveLength(0)
  expect([...(await queuedUpgradeJobs())]).toHaveLength(1)
  expect(await upgradeEvents()).toHaveLength(before + 1)
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrader: 'cloud',
    upgrade: { state: 'running', from: '1.3.0', to: '1.4.0' },
  })
  const [payload] = (await runUpgradeJobs(cloud.upgrader)) as [object]
  expect(cloud.runs).toHaveLength(1)
  expect([...(await upgradeRequestsRecorded())]).toEqual([
    { version: '1.4.0', from_version: '1.3.0', outcome: 'sent', refusal: null },
  ])
  cloud.setExecutions([{ createTime: new Date().toISOString() }])
  await database.$client`update spyria_upgrade_requests set outcome = 'queued'`
  await runUpgradeJob(cloud.upgrader, payload)
  expect(cloud.runs).toHaveLength(1)
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrade: { state: 'running', from: '1.3.0', to: '1.4.0' },
  })
})

test('a cloud that refuses the upgrade request shows its answer on the version page and is not asked again', async () => {
  const cloud = gcpCloud({ runAnswer: () => new Response('denied', { status: 403 }) })
  const onCloud = appWith({ upgrader: cloud.upgrader })
  expect((await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)).status).toBe(
    202,
  )
  const [payload] = (await runUpgradeJobs(cloud.upgrader)) as [object]
  await runUpgradeJob(cloud.upgrader, payload)
  expect(cloud.runs).toHaveLength(1)
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrade: { state: 'failed', from: '1.3.0', to: '1.4.0', message: 'Cloud Run answered 403: denied' },
  })
  expect((await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)).status).toBe(
    202,
  )
})

test('a cloud that is down is asked again by the job, and after the last attempt the page says the upgrade was not handed over', async () => {
  const cloud = gcpCloud({ runAnswer: () => new Response('unavailable', { status: 503 }) })
  const onCloud = appWith({ upgrader: cloud.upgrader })
  await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)
  expect(await runUpgradeJobs(cloud.upgrader).catch((error: Error) => error.message)).toBe(
    'Cloud Run answered 503: unavailable',
  )
  expect([...(await upgradeRequestsRecorded())]).toMatchObject([{ outcome: 'queued' }])
  expect(await runUpgradeJobs(cloud.upgrader, { isLastAttempt: true }).catch((error: Error) => error.message)).toBe(
    'Cloud Run answered 503: unavailable',
  )
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrade: { state: 'failed', message: notHandedOverMessage },
  })
})

test('a cloud that does not answer refuses the click within its deadline, with nothing recorded', async () => {
  const silent = createCloudUpgrader(gcpJob, {
    fetchWith: () => new Promise<Response>(() => {}),
    environment: {},
    deadlinesMilliseconds: { status: 50, start: 50 },
  })
  expect(
    await asked(
      aliceInAcme,
      'POST',
      '/api/spyria-version/upgrade',
      { version: '1.4.0' },
      appWith({ upgrader: silent }),
    ),
  ).toMatchObject({
    status: 504,
    body: { error: 'cloud_unanswered', message: 'The cloud did not answer within 0.05 seconds: try again' },
  })
  expect([...(await upgradeRequestsRecorded())]).toEqual([])
  expect([...(await queuedUpgradeJobs())]).toEqual([])
})

test('a request whose job never ran, such as one queued by a workspace suspended since, stops blocking upgrades after 10 minutes and is never handed over late', async () => {
  const cloud = gcpCloud()
  const onCloud = appWith({ upgrader: cloud.upgrader })
  expect((await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)).status).toBe(
    202,
  )
  const [lostJob] = (await queuedUpgradeJobs()).map(({ payload }) => payload)
  await database.$client`delete from jobs where type = ${upgradeJobType}`
  await database.$client`update spyria_upgrade_requests set requested_at = now() - interval '11 minutes'`
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrade: { state: 'failed', from: '1.3.0', to: '1.4.0', message: notHandedOverMessage },
  })
  await runUpgradeJob(cloud.upgrader, lostJob ?? {})
  expect(cloud.runs).toHaveLength(0)
  expect([...(await upgradeRequestsRecorded())]).toEqual([
    { version: '1.4.0', from_version: '1.3.0', outcome: 'refused', refusal: notHandedOverMessage },
  ])
  expect((await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)).status).toBe(
    202,
  )
  await runUpgradeJobs(cloud.upgrader)
  expect(cloud.runs).toHaveLength(1)
})

test('a late attempt whose start reached the cloud before the server stopped records the request as sent, and the page follows its run', async () => {
  const cloud = gcpCloud()
  const onCloud = appWith({ upgrader: cloud.upgrader })
  await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)
  const [lateJob] = (await queuedUpgradeJobs()).map(({ payload }) => payload)
  await database.$client`update spyria_upgrade_requests set requested_at = now() - interval '11 minutes'`
  cloud.setExecutions([{ createTime: new Date(Date.now() - 10 * 60_000).toISOString() }])
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrade: { state: 'running', from: '1.3.0', to: '1.4.0' },
  })
  expect(
    (await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)).body,
  ).toMatchObject({ message: 'An upgrade of Spyria is already running' })
  await runUpgradeJob(cloud.upgrader, lateJob ?? {})
  expect(cloud.runs).toHaveLength(0)
  expect([...(await upgradeRequestsRecorded())]).toEqual([
    { version: '1.4.0', from_version: '1.3.0', outcome: 'sent', refusal: null },
  ])
})

test('on Compose, a late attempt whose start the updater took before the server stopped records the request as sent, without asking again', async () => {
  await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' })
  const [lateJob] = (await queuedUpgradeJobs()).map(({ payload }) => payload)
  await database.$client`update spyria_upgrade_requests set requested_at = now() - interval '11 minutes'`
  updaterUpgrade = {
    state: 'running',
    from: '1.3.0',
    to: '1.4.0',
    at: new Date(Date.now() - 10 * 60_000).toISOString(),
  }
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version')).body).toMatchObject({
    upgrade: { state: 'running', from: '1.3.0', to: '1.4.0' },
  })
  await runUpgradeJob(composeUpgrader, lateJob ?? {})
  expect(upgradeRequests).toEqual([])
  expect([...(await upgradeRequestsRecorded())]).toMatchObject([{ outcome: 'sent', refusal: null }])
  updaterUpgrade = { ...updaterUpgrade, state: 'failed', message: 'Pulling the images failed' }
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version')).body).toMatchObject({
    upgrade: { state: 'failed', to: '1.4.0', message: 'Pulling the images failed' },
  })
})

test('a failed run of a request whose hand-over was never recorded shows its own failure, not a hand-over that did not happen', async () => {
  const cloud = gcpCloud()
  const onCloud = appWith({ upgrader: cloud.upgrader })
  await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)
  await database.$client`update spyria_upgrade_requests set requested_at = now() - interval '11 minutes'`
  cloud.setExecutions([
    { createTime: new Date(Date.now() - 10 * 60_000).toISOString(), completionTime: new Date().toISOString() },
  ])
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrade: {
      state: 'failed',
      from: '1.3.0',
      to: '1.4.0',
      message: 'The upgrade job failed: its log is in Cloud Logging, under the upgrade job',
    },
  })
})

test('on an instance serving several organizations, a workspace admin sees only the version running and cannot start an upgrade, which the operator runs on the machine', async () => {
  const onSeveral = appWith({ offersUpgrades: false })
  expect(await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onSeveral)).toEqual({
    status: 200,
    body: { version: '1.3.0', latest: null, isUpgradeAvailable: false, upgrader: null, upgrade: null },
  })
  expect(
    await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onSeveral),
  ).toMatchObject({ status: 409, body: { error: 'upgrades_unavailable' } })
  expect([...(await upgradeRequestsRecorded())]).toEqual([])
  expect([...(await queuedUpgradeJobs())]).toEqual([])
})

test('the start window of a request sent late counts from its hand-over, not from the click', async () => {
  const cloud = gcpCloud()
  const onCloud = appWith({ upgrader: cloud.upgrader })
  await asked(aliceInAcme, 'POST', '/api/spyria-version/upgrade', { version: '1.4.0' }, onCloud)
  await database.$client`update spyria_upgrade_requests set requested_at = now() - interval '7 minutes'`
  await runUpgradeJobs(cloud.upgrader)
  expect(cloud.runs).toHaveLength(1)
  expect((await asked(aliceInAcme, 'GET', '/api/spyria-version', undefined, onCloud)).body).toMatchObject({
    upgrade: { state: 'running', from: '1.3.0', to: '1.4.0' },
  })
})
