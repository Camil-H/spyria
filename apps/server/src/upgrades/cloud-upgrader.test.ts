import { expect, test } from 'bun:test'
import { createCloudUpgrader, statusDeadlineMilliseconds, type UpgradeJob } from './cloud-upgrader.ts'
import { releaseCheckTimeoutMilliseconds } from './release-check.ts'

type Call = { url: string; method: string; headers: Record<string, string>; body?: unknown }
const fakeCloud = (answer: (call: Call) => unknown) => {
  const calls: Call[] = []
  const fetchWith = async (url: string, init: RequestInit = {}) => {
    const call = {
      url,
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    }
    calls.push(call)
    return Response.json(answer(call) ?? {})
  }
  return { calls, fetchWith }
}
const outcome = (promise: Promise<unknown>) =>
  promise.then(
    () => 'done',
    (error: Error) => error.message,
  )
const minute = 60_000
const requestedAt = '2026-12-07T00:00:00.000Z'
const request = {
  id: 'request-1',
  version: '1.4.0',
  fromVersion: '1.3.0',
  requestedAt,
  outcome: 'sent' as const,
  refusal: null,
}
const queued = { ...request, outcome: 'queued' as const }
const onTime = { isLate: false }
const minutesAfterRequest = (minutes: number) => () => Date.parse(requestedAt) + minutes * minute
const secondsOf = (instant: string) => Date.parse(instant) / 1000

const awsJob: UpgradeJob = {
  cloud: 'aws',
  region: 'eu-west-1',
  cluster: 'spyria',
  taskDefinition: 'spyria-upgrade',
  eventBus: 'spyria-upgrade',
  eventRule: 'spyria-upgrade-rule',
}
const awsEnvironment = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }
const awsCredentials = { AccessKeyId: 'AKID', SecretAccessKey: 'secret', Token: 'token' }
const targetOf = (call: Call) => call.headers['x-amz-target']
const awsCloud = (tasks: () => object[], putEvents: object = { FailedEntryCount: 0, Entries: [{ EventId: 'e' }] }) =>
  fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2/v2/credentials/abc')) return awsCredentials
    if (targetOf(call)?.endsWith('.ListTasks')) return { taskArns: tasks().length > 0 ? ['arn:task'] : [] }
    if (targetOf(call)?.endsWith('.DescribeTasks')) return { tasks: tasks() }
    return putEvents
  })

test('on AWS the server only puts an upgrade request on the upgrade bus and never runs the task itself', async () => {
  const { calls, fetchWith } = awsCloud(() => [])
  const upgrader = createCloudUpgrader(awsJob, { fetchWith, environment: awsEnvironment })
  expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe('done')
  const put = calls.find((call) => targetOf(call) === 'AWSEvents.PutEvents')
  expect(put?.url).toBe('https://events.eu-west-1.amazonaws.com/')
  expect(put?.headers.authorization).toStartWith('AWS4-HMAC-SHA256 Credential=AKID/')
  expect(put?.headers.authorization).toContain('/eu-west-1/events/aws4_request')
  expect(put?.headers['x-amz-security-token']).toBe('token')
  expect(put?.body).toEqual({
    Entries: [
      { EventBusName: 'spyria-upgrade', Source: 'spyria.server', DetailType: 'Upgrade requested', Detail: '{}' },
    ],
  })
  expect(calls.some((call) => targetOf(call)?.endsWith('.RunTask'))).toBe(false)
})

test('on AWS an upgrade request EventBridge refuses is reported', async () => {
  const { fetchWith } = awsCloud(() => [], {
    FailedEntryCount: 1,
    Entries: [{ ErrorCode: 'InternalFailure', ErrorMessage: 'Try again' }],
  })
  const upgrader = createCloudUpgrader(awsJob, { fetchWith, environment: awsEnvironment })
  expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe(
    'EventBridge did not take the upgrade request: Try again',
  )
})

test('the status follows the request once it is sent: waiting for the job, then its run, and old runs never count', async () => {
  let tasks: object[] = [{ createdAt: secondsOf('2026-12-01T00:00:00Z'), lastStatus: 'STOPPED', containers: [{}] }]
  const { fetchWith } = awsCloud(() => tasks)
  const upgraderAt = (now: () => number) =>
    createCloudUpgrader(awsJob, { runningVersion: '1.3.0', fetchWith, environment: awsEnvironment, now })
  expect(await upgraderAt(minutesAfterRequest(1)).status(undefined)).toEqual({ isAvailable: true, upgrade: null })
  expect((await upgraderAt(minutesAfterRequest(1)).status(queued)).upgrade).toBeNull()
  expect((await upgraderAt(minutesAfterRequest(1)).status(request)).upgrade).toEqual({
    state: 'running',
    from: '1.3.0',
    to: '1.4.0',
    at: requestedAt,
  })
  expect((await upgraderAt(minutesAfterRequest(6)).status(request)).upgrade).toEqual({
    state: 'failed',
    from: '1.3.0',
    to: '1.4.0',
    at: requestedAt,
    message:
      "The upgrade job did not start or did not finish: the failed invocations of the EventBridge rule spyria-upgrade-rule, and the job's log under the stream prefix upgrade, are in CloudWatch",
  })
  tasks = [{ createdAt: secondsOf('2026-12-07T00:00:05Z'), lastStatus: 'STOPPED', containers: [{ exitCode: 1 }] }]
  expect((await upgraderAt(minutesAfterRequest(20)).status(request)).upgrade).toEqual({
    state: 'failed',
    from: '1.3.0',
    to: '1.4.0',
    at: '2026-12-07T00:00:05.000Z',
    message: 'The upgrade job failed: its log is in CloudWatch, under the stream prefix upgrade',
  })
})

test('a second run of the same request, stopped by the state lock, does not hide the run that upgrades', async () => {
  const { fetchWith } = awsCloud(() => [
    { createdAt: secondsOf('2026-12-07T00:00:05Z'), lastStatus: 'RUNNING', containers: [{}] },
    { createdAt: secondsOf('2026-12-07T00:00:20Z'), lastStatus: 'STOPPED', containers: [{ exitCode: 1 }] },
  ])
  const upgrader = createCloudUpgrader(awsJob, {
    runningVersion: '1.3.0',
    fetchWith,
    environment: awsEnvironment,
    now: minutesAfterRequest(2),
  })
  expect((await upgrader.status(request)).upgrade).toMatchObject({ state: 'running', at: '2026-12-07T00:00:05.000Z' })
})

test('starting a request again sends nothing once one of its runs started, and nothing while an older run is going', async () => {
  let tasks: object[] = [{ createdAt: secondsOf('2026-12-07T00:00:05Z'), lastStatus: 'STOPPED', containers: [{}] }]
  const { calls, fetchWith } = awsCloud(() => tasks)
  const requests = () => calls.filter((call) => targetOf(call) === 'AWSEvents.PutEvents').length
  const upgrader = createCloudUpgrader(awsJob, { fetchWith, environment: awsEnvironment })
  expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe('done')
  tasks = [{ createdAt: secondsOf('2026-12-01T00:00:00Z'), lastStatus: 'RUNNING', containers: [{}] }]
  expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe('An upgrade of Spyria is already running')
  expect(requests()).toBe(0)
  tasks = [{ createdAt: secondsOf('2026-12-01T00:00:00Z'), lastStatus: 'STOPPED', containers: [{}] }]
  expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe('done')
  expect(requests()).toBe(1)
})

test('a late hand-over sends nothing: it reports the request sent when one of its runs started, and not sent otherwise', async () => {
  let tasks: object[] = []
  const { calls, fetchWith } = awsCloud(() => tasks)
  const requests = () => calls.filter((call) => targetOf(call) === 'AWSEvents.PutEvents').length
  const upgrader = createCloudUpgrader(awsJob, {
    runningVersion: '1.3.0',
    fetchWith,
    environment: awsEnvironment,
    now: minutesAfterRequest(15),
  })
  expect(await upgrader.start('1.4.0', queued, { isLate: true })).toBe('not sent')
  tasks = [{ createdAt: secondsOf('2026-12-07T00:00:05Z'), lastStatus: 'RUNNING', containers: [{}] }]
  expect((await upgrader.status(queued)).upgrade).toMatchObject({ state: 'running', to: '1.4.0' })
  expect(await upgrader.start('1.4.0', queued, { isLate: true })).toBe('sent')
  expect(requests()).toBe(0)
})

test('once the server runs the version it was asked for, the upgrade is over even when the cloud no longer lists its run', async () => {
  const { fetchWith } = awsCloud(() => [])
  const upgraderRunning = (runningVersion: string) =>
    createCloudUpgrader(awsJob, {
      runningVersion,
      fetchWith,
      environment: awsEnvironment,
      now: minutesAfterRequest(120),
    })
  expect((await upgraderRunning('1.4.0').status(request)).upgrade).toBeNull()
  expect((await upgraderRunning('1.3.0').status(request)).upgrade?.state).toBe('failed')
})

test('on Azure the server only triggers the upgrade workflow and never starts the job itself', async () => {
  const job: UpgradeJob = {
    cloud: 'azure',
    subscription: 'sub',
    resourceGroup: 'spyria',
    job: 'spyria-upgrade',
    workflow: 'spyria-upgrade',
    trigger: 'upgrade-requested',
    clientId: 'apps-identity',
  }
  const callbackUrl = 'https://prod-1.westeurope.logic.azure.com/workflows/abc/triggers/upgrade-requested/paths/invoke'
  let executions: object[] = []
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://identity')) return { access_token: 'arm-token' }
    if (call.url.includes('/listCallbackUrl')) return { value: callbackUrl }
    if (call.url.includes('/executions')) return { value: executions }
    return {}
  })
  const environment = { IDENTITY_ENDPOINT: 'http://identity/token', IDENTITY_HEADER: 'header' }
  const upgrader = createCloudUpgrader(job, { fetchWith, environment, now: minutesAfterRequest(6) })
  expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe('done')
  const identity = calls.find((call) => call.url.startsWith('http://identity'))
  expect(identity?.url).toContain('client_id=apps-identity')
  expect(identity?.headers['x-identity-header']).toBe('header')
  const listing = calls.find((call) => call.url.includes('/listCallbackUrl'))
  expect(listing?.url).toBe(
    'https://management.azure.com/subscriptions/sub/resourceGroups/spyria/providers/Microsoft.Logic/workflows/spyria-upgrade/triggers/upgrade-requested/listCallbackUrl?api-version=2016-06-01',
  )
  expect(listing?.method).toBe('POST')
  expect(listing?.headers.authorization).toBe('Bearer arm-token')
  const trigger = calls.find((call) => call.url === callbackUrl)
  expect(trigger?.method).toBe('POST')
  expect(trigger?.body).toEqual({})
  expect(trigger?.headers.authorization).toBeUndefined()
  expect(calls.some((call) => call.url.includes('/Microsoft.App/jobs/spyria-upgrade/start'))).toBe(false)
  expect((await upgrader.status(request)).upgrade?.message).toBe(
    'The upgrade job did not start or did not finish: the run history of the Logic App spyria-upgrade and the Log Analytics workspace of Spyria say why',
  )
  executions = [
    { properties: { status: 'Succeeded', startTime: '2026-12-01T00:00:00Z' } },
    { properties: { status: 'Running', startTime: '2026-12-07T00:00:03Z' } },
  ]
  expect((await upgrader.status(request)).upgrade).toEqual({
    state: 'running',
    from: '1.3.0',
    to: '1.4.0',
    at: '2026-12-07T00:00:03Z',
  })
})

test('on Google Cloud the server runs the job as it is defined, without overrides', async () => {
  const job: UpgradeJob = { cloud: 'gcp', project: 'acme', region: 'europe-west1', job: 'spyria-upgrade' }
  let executions: object[] = []
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://metadata.google.internal')) return { access_token: 'gcp-token' }
    if (call.url.includes('/executions')) return { executions }
    return {}
  })
  const upgrader = createCloudUpgrader(job, { fetchWith, environment: {}, now: minutesAfterRequest(6) })
  expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe('done')
  expect(calls.find((call) => call.url.startsWith('http://metadata'))?.headers['metadata-flavor']).toBe('Google')
  const run = calls.find((call) => call.url.endsWith(':run'))
  expect(run?.url).toBe('https://run.googleapis.com/v2/projects/acme/locations/europe-west1/jobs/spyria-upgrade:run')
  expect(run?.body).toEqual({})
  expect((await upgrader.status(request)).upgrade?.message).toBe(
    'The upgrade job did not start or did not finish: the executions of the Cloud Run job spyria-upgrade and Cloud Logging say why',
  )
  executions = [{ createTime: '2026-12-07T00:00:02Z', completionTime: '2026-12-07T00:10:00Z', succeededCount: 1 }]
  expect((await upgrader.status(request)).upgrade).toEqual({
    state: 'succeeded',
    from: '1.3.0',
    to: '1.4.0',
    at: '2026-12-07T00:00:02Z',
  })
})

test('a cloud refusing the request reaches the admin with its answer, and one that is down answers so it is tried again', async () => {
  const { fetchWith } = fakeCloud(() => undefined)
  const answering = (status: number) => async (url: string, init?: RequestInit) =>
    url.endsWith(':run') ? new Response('denied', { status }) : fetchWith(url, init)
  const startWith = (status: number) =>
    outcome(
      createCloudUpgrader(
        { cloud: 'gcp', project: 'p', region: 'r', job: 'j' },
        { fetchWith: answering(status), environment: {} },
      ).start('1.4.0', queued, onTime),
    )
  expect(await startWith(403)).toBe('Cloud Run answered 403: denied')
  const unavailable = await createCloudUpgrader(
    { cloud: 'gcp', project: 'p', region: 'r', job: 'j' },
    { fetchWith: answering(503), environment: {} },
  )
    .start('1.4.0', queued, onTime)
    .catch((error: Error) => error)
  expect(unavailable).toMatchObject({ code: 'cloud_unavailable', message: 'Cloud Run answered 503: denied' })
})

test('a cloud that does not answer, or stalls in its answer, is reported within the deadline of the status or of the start', async () => {
  const silent = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) =>
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
    )
  const stalledBody = async (_url: string, init?: RequestInit) =>
    new Response(
      new ReadableStream({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode('{"access'))
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
        },
      }),
    )
  const deaf = () => new Promise<Response>(() => {})
  const gcp: UpgradeJob = { cloud: 'gcp', project: 'p', region: 'r', job: 'j' }
  for (const fetchWith of [silent, stalledBody, deaf]) {
    const upgrader = createCloudUpgrader(gcp, {
      fetchWith,
      environment: {},
      deadlinesMilliseconds: { status: 50, start: 100 },
    })
    const startedAt = Date.now()
    expect(await outcome(upgrader.status(request))).toBe('The cloud did not answer within 0.05 seconds: try again')
    expect(await outcome(upgrader.start('1.4.0', queued, onTime))).toBe(
      'The cloud did not answer within 0.1 seconds: try again',
    )
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  }
})

test('the version page and the upgrade request ask GitHub and the cloud within the 10 seconds Bun gives a request', () => {
  expect(releaseCheckTimeoutMilliseconds + statusDeadlineMilliseconds).toBeLessThan(10_000)
})
