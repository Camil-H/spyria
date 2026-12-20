import { expect, test } from 'bun:test'
import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { MachinePowerState } from '@spyria/runtime/server'
import { CloudRefused } from '../cloud/identity.ts'
import { createAwsMachineCloud, parsedXml } from './aws.ts'
import type { MachineCloudContext } from './machine-context.ts'

type Call = { url: string; headers: Record<string, string>; parameters: Record<string, string> }
type Answer = { status?: number; xml: string }

const credentials = { AccessKeyId: 'AKIDCREATED', SecretAccessKey: 'created-host-secret', Token: 'session-token' }
const claimUrl = 'https://spyria.example.com/h/CLAIMCODE1234567'
const userData = `#cloud-config\nruncmd:\n  - spyria-host ${claimUrl}\n`
const workspaceId = 'workspace-1' as WorkspaceId
const hostId = '0b6f3c1e-8f4a-4d2b-9c71-5a2e8d9f0a11' as RuntimeHostId
const createKey = `${hostId}-1`

type Live = { id: string; state: string }[]

const described = (instances: Live): Answer => ({
  xml: `<?xml version="1.0" encoding="UTF-8"?>
<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">
  <requestId>req-1</requestId>
  <reservationSet><item><reservationId>r-1</reservationId><instancesSet>${instances
    .map(
      ({ id, state }) => `<item>
    <instanceId>${id}</instanceId>
    <instanceState><code>16</code><name>${state}</name></instanceState>
    <tagSet><item><key>Name</key><value>spyria-created-x</value></item></tagSet>
  </item>`,
    )
    .join('')}</instancesSet></item></reservationSet>
</DescribeInstancesResponse>`,
})
const isLookup = (call: Call) => call.parameters.Action === 'DescribeInstances'

const fakeEc2 = (answer: (call: Call) => Answer | undefined, live: () => Live = () => []) => {
  const calls: Call[] = []
  const lookups: Call[] = []
  const fetchWith = async (url: string, init: RequestInit = {}) => {
    if (url.startsWith('http://169.254.170.2')) return Response.json(credentials)
    const call = {
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      parameters: Object.fromEntries(new URLSearchParams(String(init.body))),
    }
    const { status = 200, xml } = isLookup(call)
      ? (answer(call) ?? described(live()))
      : (answer(call) ?? { xml: '<Answer/>' })
    ;(isLookup(call) ? lookups : calls).push(call)
    return new Response(xml, { status, headers: { 'content-type': 'text/xml' } })
  }
  const context: MachineCloudContext = {
    deployment: 'spyria',
    fetchWith,
    environment: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' },
    userDataOf: async (url) => userData.replace(claimUrl, url),
    now: () => new Date('2026-12-19T10:00:00Z'),
  }
  const cloud = createAwsMachineCloud({ cloud: 'aws', region: 'eu-west-1', launchTemplateId: 'lt-0abc' }, context)
  return { calls, lookups, cloud }
}

const ran = (instanceId: string) => ({
  xml: `<?xml version="1.0" encoding="UTF-8"?>
<RunInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/">
  <requestId>req-1</requestId>
  <reservationId>r-1</reservationId>
  <instancesSet><item><instanceId>${instanceId}</instanceId><instanceState><code>0</code><name>pending</name></instanceState></item></instancesSet>
</RunInstancesResponse>`,
})

const refused = (status: number, code: string, message: string) => ({
  status,
  xml: `<?xml version="1.0" encoding="UTF-8"?>
<Response><Errors><Error><Code>${code}</Code><Message>${message}</Message></Error></Errors><RequestID>req-9</RequestID></Response>`,
})

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  )

const tagsOf = (parameters: Record<string, string>, index: number) =>
  Object.fromEntries(
    Object.keys(parameters)
      .filter((name) => name.startsWith(`TagSpecification.${index}.Tag.`) && name.endsWith('.Key'))
      .map((name) => [parameters[name], parameters[name.replace(/Key$/, 'Value')]]),
  )

const launches = (call: Call) => (call.parameters.Action === 'RunInstances' ? ran('i-0123') : undefined)

test('a created host runs from the launch template with its size, cloud-init and tags, signed with the task role', async () => {
  const { calls, cloud } = fakeEc2(launches)
  await cloud.create({ workspaceId, hostId, size: 'medium', claimUrl, createKey })
  const [call] = calls
  expect(call?.url).toBe('https://ec2.eu-west-1.amazonaws.com/')
  expect(call?.headers.authorization).toStartWith(
    'AWS4-HMAC-SHA256 Credential=AKIDCREATED/20261219/eu-west-1/ec2/aws4_request',
  )
  expect(call?.headers['x-amz-security-token']).toBe('session-token')
  expect(call?.headers['content-type']).toStartWith('application/x-www-form-urlencoded')
  const parameters = call?.parameters ?? {}
  expect(parameters).toMatchObject({
    Action: 'RunInstances',
    Version: '2016-11-15',
    'LaunchTemplate.LaunchTemplateId': 'lt-0abc',
    'LaunchTemplate.Version': '$Default',
    InstanceType: 'm7g.xlarge',
    MinCount: '1',
    MaxCount: '1',
    'TagSpecification.1.ResourceType': 'instance',
    'TagSpecification.2.ResourceType': 'volume',
  })
  expect(Buffer.from(parameters.UserData ?? '', 'base64').toString()).toBe(userData)
  const tags = {
    'spyria:created-host': 'spyria',
    'spyria:workspace': 'workspace-1',
    'spyria:host': hostId,
    Name: 'spyria-created-0b6f3c1e8f4a',
  }
  expect(tagsOf(parameters, 1)).toEqual(tags)
  expect(tagsOf(parameters, 2)).toEqual(tags)
})

test('every instance of a host is found by the deployment and host tags, among the instances not terminated', async () => {
  let live: Live = []
  const { calls, lookups, cloud } = fakeEc2(launches, () => live)
  await cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })
  live = [{ id: 'i-0123', state: 'pending' }]
  await cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey: `${hostId}-2` })
  expect(calls.map((call) => call.parameters.Action)).toEqual(['RunInstances'])
  expect(lookups).toHaveLength(2)
  expect(lookups[0]?.parameters).toMatchObject({
    'Filter.1.Name': 'tag:spyria:created-host',
    'Filter.1.Value.1': 'spyria',
    'Filter.2.Name': 'tag:spyria:host',
    'Filter.2.Value.1': hostId,
    'Filter.3.Name': 'instance-state-name',
    'Filter.3.Value.1': 'pending',
    'Filter.3.Value.4': 'stopped',
  })
  expect(Object.values(lookups[0]?.parameters ?? {})).not.toContain('terminated')
})

test('each size runs its instance type', async () => {
  const { calls, cloud } = fakeEc2(launches)
  for (const size of ['small', 'medium', 'large'] as const)
    await cloud.create({ workspaceId, hostId, size, claimUrl, createKey })
  expect(calls.map((call) => call.parameters.InstanceType)).toEqual(['m7g.large', 'm7g.xlarge', 'm7g.2xlarge'])
})

test('a retried create sends the same client token, so EC2 answers with the instance it already runs, and Try again sends another', async () => {
  const { calls, cloud } = fakeEc2(launches)
  await cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })
  await cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })
  await cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey: `${hostId}-2` })
  const [first, retried, other] = calls.map((call) => call.parameters.ClientToken)
  expect(first).toBe(createKey)
  expect(retried).toBe(first)
  expect(other).not.toBe(first)
  expect(first?.length).toBeLessThanOrEqual(64)
})

test('start, stop, resize and remove act on every live instance of the host, and on none when it has none', async () => {
  const live = [
    { id: 'i-0123', state: 'stopped' },
    { id: 'i-0456', state: 'running' },
  ]
  const { calls, cloud } = fakeEc2(
    () => undefined,
    () => live,
  )
  await cloud.start(hostId)
  await cloud.stop(hostId)
  await cloud.resize(hostId, 'large')
  await cloud.remove(hostId)
  const both = { 'InstanceId.1': 'i-0123', 'InstanceId.2': 'i-0456' }
  const version = '2016-11-15'
  expect(calls.map((call) => call.parameters)).toEqual([
    { Action: 'StartInstances', Version: version, ...both },
    { Action: 'StopInstances', Version: version, ...both },
    { Action: 'ModifyInstanceAttribute', Version: version, InstanceId: 'i-0123', 'InstanceType.Value': 'm7g.2xlarge' },
    { Action: 'ModifyInstanceAttribute', Version: version, InstanceId: 'i-0456', 'InstanceType.Value': 'm7g.2xlarge' },
    { Action: 'TerminateInstances', Version: version, ...both },
  ])
  const none = fakeEc2(() => undefined)
  await none.cloud.stop(hostId)
  await none.cloud.remove(hostId)
  expect(none.calls).toEqual([])
})

test('removing an instance that is already gone succeeds, any other refusal does not', async () => {
  const live = () => [{ id: 'i-0123', state: 'running' }]
  const gone = fakeEc2(
    (call) =>
      call.parameters.Action === 'TerminateInstances'
        ? refused(400, 'InvalidInstanceID.NotFound', "The instance ID 'i-0123' does not exist")
        : undefined,
    live,
  )
  expect(await errorOf(gone.cloud.remove(hostId))).toBeUndefined()
  const denied = fakeEc2(
    (call) =>
      call.parameters.Action === 'TerminateInstances'
        ? refused(403, 'UnauthorizedOperation', 'You are not authorized to perform this operation.')
        : undefined,
    live,
  )
  const error = await errorOf(denied.cloud.remove(hostId))
  expect(error).toBeInstanceOf(CloudRefused)
  expect((error as CloudRefused).status).toBe(403)
  expect((error as CloudRefused).message).toContain('UnauthorizedOperation')
})

test('a refused create names the AWS error code, but never the cloud-init, the claim URL or the credentials', async () => {
  const { cloud } = fakeEc2((call) =>
    call.parameters.Action === 'RunInstances'
      ? refused(
          400,
          'InvalidParameterValue',
          `Value (${call.parameters.UserData}) for parameter userData is invalid, it reached ${claimUrl}`,
        )
      : undefined,
  )
  const error = await errorOf(cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey }))
  expect(error).toBeInstanceOf(CloudRefused)
  const message = (error as CloudRefused).message
  expect(message).toContain('EC2 RunInstances answered 400: InvalidParameterValue')
  for (const secret of [
    claimUrl,
    'CLAIMCODE',
    Buffer.from(userData).toString('base64'),
    'AKIDCREATED',
    'created-host-secret',
    'session-token',
  ])
    expect(message).not.toContain(secret)
})

test('the state of a host is read from the EC2 state names of its live instances, and a host with none is missing', async () => {
  const expected: [Live, MachinePowerState][] = [
    [[{ id: 'i-0123', state: 'running' }], 'running'],
    [[{ id: 'i-0123', state: 'stopped' }], 'stopped'],
    [[{ id: 'i-0123', state: 'pending' }], 'changing'],
    [[{ id: 'i-0123', state: 'stopping' }], 'changing'],
    [
      [
        { id: 'i-0123', state: 'stopped' },
        { id: 'i-0456', state: 'running' },
      ],
      'running',
    ],
    [[], 'missing'],
  ]
  for (const [live, powerState] of expected) {
    const { lookups, cloud } = fakeEc2(
      () => undefined,
      () => live,
    )
    expect(await cloud.stateOf(hostId)).toBe(powerState)
    expect(lookups).toHaveLength(1)
  }
})

test('a refused state read is a refusal', async () => {
  const { cloud } = fakeEc2(() =>
    refused(403, 'UnauthorizedOperation', 'You are not authorized to perform this operation.'),
  )
  const error = await errorOf(cloud.stateOf(hostId))
  expect(error).toBeInstanceOf(CloudRefused)
  expect((error as CloudRefused).status).toBe(403)
  expect((error as CloudRefused).message).toContain('EC2 DescribeInstances answered 403: UnauthorizedOperation')
})

test('XML text is read with its entities decoded and self-closing elements kept empty', () => {
  const root = parsedXml('<?xml version="1.0"?><a><b>Tom &amp; Jerry &lt;3 &#233;</b><c/><d>x</d></a>')
  const [a] = root.children
  expect(a?.children.map((child) => [child.name, child.text])).toEqual([
    ['b', 'Tom & Jerry <3 é'],
    ['c', ''],
    ['d', 'x'],
  ])
})
