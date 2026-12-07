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

const awsJob: UpgradeJob = {
  cloud: 'aws',
  region: 'eu-west-1',
  cluster: 'spyria',
  taskDefinition: 'spyria-upgrade',
  subnets: ['subnet-a'],
  securityGroups: ['sg-upgrade'],
}
const awsEnvironment = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }
const awsCredentials = { AccessKeyId: 'AKID', SecretAccessKey: 'secret', Token: 'token' }
const targetOf = (call: Call) => call.headers['x-amz-target']?.split('.')[1]

test('on AWS the server signs with its task role, runs the upgrade task with the version and the running one, and reads its state', async () => {
  let tasks: object[] = []
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2/v2/credentials/abc')) return awsCredentials
    if (targetOf(call) === 'ListTasks') return { taskArns: tasks.length > 0 ? ['arn:task'] : [] }
    if (targetOf(call) === 'DescribeTasks') return { tasks }
    return { failures: [] }
  })
  const upgrader = createCloudUpgrader(awsJob, '1.3.0', { fetchWith, environment: awsEnvironment })
  expect(await upgrader.status()).toEqual({ isAvailable: true, upgrade: null })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('done')
  const run = calls.find((call) => targetOf(call) === 'RunTask')
  expect(run?.url).toBe('https://ecs.eu-west-1.amazonaws.com/')
  expect(run?.headers.authorization).toStartWith('AWS4-HMAC-SHA256 Credential=AKID/')
  expect(run?.headers['x-amz-security-token']).toBe('token')
  expect(run?.body).toMatchObject({
    cluster: 'spyria',
    taskDefinition: 'spyria-upgrade',
    networkConfiguration: { awsvpcConfiguration: { subnets: ['subnet-a'], securityGroups: ['sg-upgrade'] } },
    overrides: {
      containerOverrides: [{ name: 'upgrade', command: ['cloud-upgrade', 'aws', '1.4.0', '--from', '1.3.0'] }],
    },
  })
  tasks = [
    {
      createdAt: 1_800_000_000,
      lastStatus: 'STOPPED',
      containers: [{ exitCode: 1 }],
      overrides: { containerOverrides: [{ command: ['cloud-upgrade', 'aws', '1.4.0', '--from', '1.3.0'] }] },
    },
  ]
  expect((await upgrader.status()).upgrade).toMatchObject({ state: 'failed', from: '1.3.0', to: '1.4.0' })
  tasks = [{ ...tasks[0], lastStatus: 'RUNNING', containers: [{}] }]
  expect(await outcome(upgrader.start('1.4.0'))).toBe('An upgrade of Spyria is already running')
})

test('on AWS a task ECS refuses to start is reported', async () => {
  const { fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://169.254.170.2')) return awsCredentials
    if (targetOf(call) === 'ListTasks') return { taskArns: [] }
    return { failures: [{ reason: 'RESOURCE:MEMORY' }] }
  })
  const upgrader = createCloudUpgrader(awsJob, '1.3.0', { fetchWith, environment: awsEnvironment })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('ECS did not start the upgrade job: RESOURCE:MEMORY')
})

test('on Azure the server starts the job with its managed identity and reads the newest execution', async () => {
  const job: UpgradeJob = {
    cloud: 'azure',
    subscription: 'sub',
    resourceGroup: 'spyria',
    job: 'spyria-upgrade',
    image: 'ghcr.io/camil-h/spyria-updater:1.3.0',
    clientId: 'apps-identity',
  }
  let executions: object[] = []
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://identity')) return { access_token: 'arm-token' }
    if (call.url.includes('/executions')) return { value: executions }
    if (call.method === 'GET' && call.url.includes('/jobs/spyria-upgrade?'))
      return {
        properties: {
          template: {
            containers: [
              {
                name: 'upgrade',
                image: job.image,
                args: ['cloud-upgrade', 'azure'],
                env: [{ name: 'TF_VAR_spyria_version', value: '1.3.0' }],
                resources: { cpu: 1, memory: '2Gi' },
              },
            ],
          },
        },
      }
    return {}
  })
  const upgrader = createCloudUpgrader(job, '1.3.0', {
    fetchWith,
    environment: { IDENTITY_ENDPOINT: 'http://identity/token', IDENTITY_HEADER: 'header' },
  })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('done')
  const identity = calls.find((call) => call.url.startsWith('http://identity'))
  expect(identity?.url).toContain('client_id=apps-identity')
  expect(identity?.headers['x-identity-header']).toBe('header')
  const start = calls.find((call) => call.url.includes('/start'))
  expect(start?.url).toBe(
    'https://management.azure.com/subscriptions/sub/resourceGroups/spyria/providers/Microsoft.App/jobs/spyria-upgrade/start?api-version=2024-03-01',
  )
  expect(start?.headers.authorization).toBe('Bearer arm-token')
  expect(start?.body).toEqual({
    containers: [
      {
        name: 'upgrade',
        image: job.image,
        args: ['cloud-upgrade', 'azure', '1.4.0', '--from', '1.3.0'],
        env: [{ name: 'TF_VAR_spyria_version', value: '1.3.0' }],
        resources: { cpu: 1, memory: '2Gi' },
      },
    ],
  })
  executions = [
    {
      properties: {
        status: 'Succeeded',
        startTime: '2026-12-01T00:00:00Z',
        template: { containers: [{ args: ['cloud-upgrade', 'azure', '1.3.0', '--from', '1.2.0'] }] },
      },
    },
    {
      properties: {
        status: 'Running',
        startTime: '2026-12-07T00:00:00Z',
        template: { containers: [{ args: ['cloud-upgrade', 'azure', '1.4.0', '--from', '1.3.0'] }] },
      },
    },
  ]
  expect((await upgrader.status()).upgrade).toEqual({
    state: 'running',
    from: '1.3.0',
    to: '1.4.0',
    at: '2026-12-07T00:00:00Z',
  })
})

test('on Google Cloud the server runs the job with its service account and reads the newest execution', async () => {
  const job: UpgradeJob = { cloud: 'gcp', project: 'acme', region: 'europe-west1', job: 'spyria-upgrade' }
  let executions: object[] = []
  const { calls, fetchWith } = fakeCloud((call) => {
    if (call.url.startsWith('http://metadata.google.internal')) return { access_token: 'gcp-token' }
    if (call.url.includes('/executions')) return { executions }
    return {}
  })
  const upgrader = createCloudUpgrader(job, '1.3.0', { fetchWith, environment: {} })
  expect(await outcome(upgrader.start('1.4.0'))).toBe('done')
  expect(calls.find((call) => call.url.startsWith('http://metadata'))?.headers['metadata-flavor']).toBe('Google')
  const run = calls.find((call) => call.url.endsWith(':run'))
  expect(run?.url).toBe('https://run.googleapis.com/v2/projects/acme/locations/europe-west1/jobs/spyria-upgrade:run')
  expect(run?.body).toEqual({
    overrides: { containerOverrides: [{ args: ['cloud-upgrade', 'gcp', '1.4.0', '--from', '1.3.0'] }] },
  })
  executions = [
    {
      createTime: '2026-12-07T00:00:00Z',
      completionTime: '2026-12-07T00:10:00Z',
      succeededCount: 1,
      template: { containers: [{ args: ['cloud-upgrade', 'gcp', '1.4.0', '--from', '1.3.0'] }] },
    },
  ]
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
