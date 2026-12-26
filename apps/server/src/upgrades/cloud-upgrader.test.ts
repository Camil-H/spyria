import { expect, test } from 'bun:test'
import { createCloudUpgrader, type UpgradeJob } from './cloud-upgrader.ts'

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
const latestRelease = async () => ({ version: '1.4.0', publishedAt: '2026-12-05T00:00:00Z' })

const awsJob: UpgradeJob = {
  cloud: 'aws',
  region: 'eu-west-1',
  cluster: 'spyria',
  taskDefinition: 'spyria-upgrade',
  eventBus: 'spyria-upgrade',
}
const awsEnvironment = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }
const awsCredentials = { AccessKeyId: 'AKID', SecretAccessKey: 'secret', Token: 'token' }
const targetOf = (call: Call) => call.headers['x-amz-target']

test('on AWS the server only puts an upgrade request on the upgrade bus, never runs the task itself, and reads its state', async () => {
  let tasks: object[] = []
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2/v2/credentials/abc')) return awsCredentials
    if (targetOf(call)?.endsWith('.ListTasks')) return { taskArns: tasks.length > 0 ? ['arn:task'] : [] }
    if (targetOf(call)?.endsWith('.DescribeTasks')) return { tasks }
    tasks = [{ createdAt: Date.now() / 1000, lastStatus: 'PROVISIONING', containers: [{}] }]
    return { FailedEntryCount: 0, Entries: [{ EventId: 'event' }] }
  })
  const upgrader = createCloudUpgrader(awsJob, '1.3.0', { fetchWith, environment: awsEnvironment, latestRelease })
  expect(await upgrader.status()).toEqual({ isAvailable: true, upgrade: null })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('done')
  const request = calls.find((call) => targetOf(call) === 'AWSEvents.PutEvents')
  expect(request?.url).toBe('https://events.eu-west-1.amazonaws.com/')
  expect(request?.headers.authorization).toStartWith('AWS4-HMAC-SHA256 Credential=AKID/')
  expect(request?.headers.authorization).toContain('/eu-west-1/events/aws4_request')
  expect(request?.headers['x-amz-security-token']).toBe('token')
  expect(request?.body).toEqual({
    Entries: [
      { EventBusName: 'spyria-upgrade', Source: 'spyria.server', DetailType: 'Upgrade requested', Detail: '{}' },
    ],
  })
  expect(calls.some((call) => targetOf(call)?.endsWith('.RunTask'))).toBe(false)
  tasks = [
    { createdAt: Date.parse('2026-12-07T00:00:00Z') / 1000, lastStatus: 'STOPPED', containers: [{ exitCode: 1 }] },
  ]
  expect((await upgrader.status()).upgrade).toMatchObject({ state: 'failed', from: '1.3.0', to: '1.4.0' })
  tasks = [{ ...tasks[0], lastStatus: 'RUNNING', containers: [{}] }]
  expect(await outcome(upgrader.start('1.4.0'))).toBe('An upgrade of Spyria is already running')
})

test('on AWS an upgrade that ended before the latest release was published is not reported against it', async () => {
  const { fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2')) return awsCredentials
    if (targetOf(call)?.endsWith('.ListTasks')) return { taskArns: ['arn:task'] }
    return {
      tasks: [
        { createdAt: Date.parse('2026-12-01T00:00:00Z') / 1000, lastStatus: 'STOPPED', containers: [{ exitCode: 1 }] },
      ],
    }
  })
  const upgrader = createCloudUpgrader(awsJob, '1.3.0', { fetchWith, environment: awsEnvironment, latestRelease })
  expect(await upgrader.status()).toEqual({ isAvailable: true, upgrade: null })
})

const quickWait = { timeoutMilliseconds: 50, pollMilliseconds: 10 }

test('an upgrade request the cloud takes but that starts no job is refused with where to look, and no second request is sent until the job starts', async () => {
  const olderRun = {
    createdAt: Date.parse('2026-12-07T00:00:00Z') / 1000,
    lastStatus: 'STOPPED',
    containers: [{ exitCode: 1 }],
  }
  let tasks: object[] = [olderRun]
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2')) return awsCredentials
    if (targetOf(call)?.endsWith('.ListTasks')) return { taskArns: ['arn:task'] }
    if (targetOf(call)?.endsWith('.DescribeTasks')) return { tasks }
    return { FailedEntryCount: 0, Entries: [{ EventId: 'event' }] }
  })
  const upgrader = createCloudUpgrader(awsJob, '1.3.0', {
    fetchWith,
    environment: awsEnvironment,
    latestRelease,
    startWait: quickWait,
  })
  const requests = () => calls.filter((call) => targetOf(call) === 'AWSEvents.PutEvents').length
  expect(await outcome(upgrader.start('1.4.0'))).toBe(
    'The cloud took the upgrade request but has not started the job yet: the failed invocations of the EventBridge rule spyria-upgrade are in CloudWatch. Spyria takes no other request for 10 minutes, so the job does not run twice.',
  )
  expect(await outcome(upgrader.start('1.4.0'))).toBe(
    'The last upgrade request is still waiting for the cloud to start the job: the failed invocations of the EventBridge rule spyria-upgrade are in CloudWatch',
  )
  expect(requests()).toBe(1)
  tasks = [{ createdAt: Date.now() / 1000, lastStatus: 'RUNNING', containers: [{}] }]
  expect(await outcome(upgrader.start('1.4.0'))).toBe('An upgrade of Spyria is already running')
  expect(requests()).toBe(1)
})

test('a cloud that fails to answer while the server waits for the job does not end the wait', async () => {
  let tasks: object[] = []
  let failures = 0
  const { fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2')) return awsCredentials
    if (targetOf(call)?.endsWith('.ListTasks')) return { taskArns: tasks.length > 0 ? ['arn:task'] : [] }
    if (targetOf(call)?.endsWith('.DescribeTasks')) return { tasks }
    tasks = [{ createdAt: Date.now() / 1000, lastStatus: 'PROVISIONING', containers: [{}] }]
    return { FailedEntryCount: 0, Entries: [{ EventId: 'event' }] }
  })
  const throttledOnce = async (url: string, init?: RequestInit) =>
    tasks.length > 0 && failures++ === 0 ? new Response('Rate exceeded', { status: 429 }) : fetchWith(url, init)
  const upgrader = createCloudUpgrader(awsJob, '1.3.0', {
    fetchWith: throttledOnce,
    environment: awsEnvironment,
    startWait: { timeoutMilliseconds: 1000, pollMilliseconds: 10 },
  })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('done')
  expect(failures).toBeGreaterThan(1)
})

test('on Azure and Google Cloud a request that starts no job says where to look', async () => {
  const azure = createCloudUpgrader(
    {
      cloud: 'azure',
      subscription: 'sub',
      resourceGroup: 'spyria',
      job: 'spyria-upgrade',
      workflow: 'spyria-upgrade',
      trigger: 'upgrade-requested',
      clientId: 'apps-identity',
    },
    '1.3.0',
    {
      fetchWith: fakeCloud((call) => {
        if (call.url.startsWith('http://identity')) return { access_token: 'arm-token' }
        if (call.url.includes('/listCallbackUrl')) return { value: 'https://logic.example/invoke' }
        if (call.url.includes('/executions')) return { value: [] }
        return {}
      }).fetchWith,
      environment: { IDENTITY_ENDPOINT: 'http://identity/token', IDENTITY_HEADER: 'header' },
      startWait: quickWait,
    },
  )
  expect(await outcome(azure.start('1.4.0'))).toBe(
    'The cloud took the upgrade request but has not started the job yet: the run history of the Logic App spyria-upgrade says why. Spyria takes no other request for 10 minutes, so the job does not run twice.',
  )
  const gcp = createCloudUpgrader(
    { cloud: 'gcp', project: 'acme', region: 'europe-west1', job: 'spyria-upgrade' },
    '1.3.0',
    {
      fetchWith: fakeCloud((call) => {
        if (call.url.startsWith('http://metadata.google.internal')) return { access_token: 'gcp-token' }
        if (call.url.includes('/executions')) return { executions: [] }
        return {}
      }).fetchWith,
      environment: {},
      startWait: quickWait,
    },
  )
  expect(await outcome(gcp.start('1.4.0'))).toBe(
    'The cloud took the upgrade request but has not started the job yet: the executions of the Cloud Run job spyria-upgrade say why. Spyria takes no other request for 10 minutes, so the job does not run twice.',
  )
})

test('on AWS an upgrade request EventBridge refuses is reported', async () => {
  const { fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2')) return awsCredentials
    if (targetOf(call)?.endsWith('.ListTasks')) return { taskArns: [] }
    return { FailedEntryCount: 1, Entries: [{ ErrorCode: 'InternalFailure', ErrorMessage: 'Try again' }] }
  })
  const upgrader = createCloudUpgrader(awsJob, '1.3.0', { fetchWith, environment: awsEnvironment })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('EventBridge did not take the upgrade request: Try again')
})

test('on Azure the server only triggers the upgrade workflow, never starts the job itself, and reads the newest execution', async () => {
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
    if (call.url === callbackUrl)
      executions = [{ properties: { status: 'Running', startTime: new Date().toISOString() } }]
    if (call.url.includes('/executions')) return { value: executions }
    return {}
  })
  const upgrader = createCloudUpgrader(job, '1.3.0', {
    fetchWith,
    environment: { IDENTITY_ENDPOINT: 'http://identity/token', IDENTITY_HEADER: 'header' },
    latestRelease,
  })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('done')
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
  executions = [
    { properties: { status: 'Succeeded', startTime: '2026-12-06T00:00:00Z' } },
    { properties: { status: 'Running', startTime: '2026-12-07T00:00:00Z' } },
  ]
  expect((await upgrader.status()).upgrade).toEqual({
    state: 'running',
    from: '1.3.0',
    to: '1.4.0',
    at: '2026-12-07T00:00:00Z',
  })
})

test('on Google Cloud the server runs the job as it is defined, without overrides, and reads the newest execution', async () => {
  const job: UpgradeJob = { cloud: 'gcp', project: 'acme', region: 'europe-west1', job: 'spyria-upgrade' }
  let executions: object[] = []
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://metadata.google.internal')) return { access_token: 'gcp-token' }
    if (call.url.includes('/executions')) return { executions }
    if (call.url.endsWith(':run')) executions = [{ createTime: new Date().toISOString() }]
    return {}
  })
  const upgrader = createCloudUpgrader(job, '1.3.0', { fetchWith, environment: {}, latestRelease })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('done')
  expect(calls.find((call) => call.url.startsWith('http://metadata'))?.headers['metadata-flavor']).toBe('Google')
  const run = calls.find((call) => call.url.endsWith(':run'))
  expect(run?.url).toBe('https://run.googleapis.com/v2/projects/acme/locations/europe-west1/jobs/spyria-upgrade:run')
  expect(run?.body).toEqual({})
  executions = [{ createTime: '2026-12-07T00:00:00Z', completionTime: '2026-12-07T00:10:00Z', succeededCount: 1 }]
  expect((await upgrader.status()).upgrade).toEqual({
    state: 'succeeded',
    from: '1.3.0',
    to: '1.4.0',
    at: '2026-12-07T00:00:00Z',
  })
})

test('a cloud refusing the request reaches the admin with its answer', async () => {
  const { fetchWith } = fakeCloud(() => undefined)
  const refusing = async (url: string, init?: RequestInit) =>
    url.endsWith(':run') ? new Response('denied', { status: 403 }) : fetchWith(url, init)
  const upgrader = createCloudUpgrader({ cloud: 'gcp', project: 'p', region: 'r', job: 'j' }, '1.3.0', {
    fetchWith: refusing,
    environment: {},
  })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('Cloud Run answered 403: denied')
})
