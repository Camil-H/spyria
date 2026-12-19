import { expect, test } from 'bun:test'
import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { MachinePowerState } from '@spyria/runtime/server'
import { CloudRefused } from '../cloud/identity.ts'
import { createGcpMachineCloud } from './gcp.ts'
import type { MachineCloudContext } from './machine-context.ts'

type Call = { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> | undefined }
type Answer = { status?: number; json: unknown }

const accessToken = 'ya29.created-host-token'
const claimUrl = 'https://spyria.example.com/h/CLAIMCODE1234567'
const userData = `#cloud-config\nruncmd:\n  - spyria-host ${claimUrl}\n`
const workspaceId = 'workspace-1' as WorkspaceId
const hostId = '0b6f3c1e-8f4a-4d2b-9c71-5a2e8d9f0a11' as RuntimeHostId
const createKey = `${hostId}-1`
const zoneUrl = 'https://compute.googleapis.com/compute/v1/projects/project/zones/europe-west1-b'
const done: Answer = { json: { name: 'operation-1', status: 'DONE' } }

const fakeCompute = (answer: (call: Call) => Answer | undefined) => {
  const calls: Call[] = []
  const fetchWith = async (url: string, init: RequestInit = {}) => {
    if (url.startsWith('http://metadata.google.internal/'))
      return Response.json({ access_token: accessToken, expires_in: 3599, token_type: 'Bearer' })
    const call = {
      method: init.method ?? 'GET',
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    }
    calls.push(call)
    const { status = 200, json } = answer(call) ?? done
    return Response.json(json, { status })
  }
  const context: MachineCloudContext = {
    deployment: 'spyria',
    fetchWith,
    environment: {},
    userDataOf: async (url) => userData.replace(claimUrl, url),
    now: () => new Date('2026-12-19T10:00:00Z'),
  }
  const cloud = createGcpMachineCloud(
    {
      cloud: 'gcp',
      project: 'project',
      zone: 'europe-west1-b',
      instanceTemplate: 'projects/project/global/instanceTemplates/spyria-created-host',
    },
    context,
  )
  return { calls, cloud }
}

const refused = (status: number, reason: string, message: string) => ({
  status,
  json: { error: { code: status, message, errors: [{ message, domain: 'global', reason }] } },
})

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  )

test('a created host is inserted from the instance template with its name, size, cloud-init and labels, with the service account token', async () => {
  const { calls, cloud } = fakeCompute(() => undefined)
  expect(await cloud.create({ workspaceId, hostId, size: 'medium', claimUrl, createKey })).toEqual({
    machineId: 'spyria-created-0b6f3c1e8f4a',
  })
  const [call] = calls
  expect(call?.method).toBe('POST')
  const url = new URL(call?.url ?? '')
  expect(`${url.origin}${url.pathname}`).toBe(`${zoneUrl}/instances`)
  expect(url.searchParams.get('sourceInstanceTemplate')).toBe(
    'projects/project/global/instanceTemplates/spyria-created-host',
  )
  expect(call?.headers.authorization).toBe(`Bearer ${accessToken}`)
  expect(call?.headers['content-type']).toBe('application/json')
  expect(call?.body).toEqual({
    name: 'spyria-created-0b6f3c1e8f4a',
    machineType: 'zones/europe-west1-b/machineTypes/e2-standard-4',
    metadata: {
      items: [
        { key: 'user-data', value: userData },
        { key: 'block-project-ssh-keys', value: 'true' },
        { key: 'enable-oslogin', value: 'TRUE' },
      ],
    },
    labels: { 'spyria-created-host': 'spyria', 'spyria-workspace': 'workspace-1', 'spyria-host': hostId },
  })
  expect(call?.body).not.toHaveProperty('serviceAccounts')
  expect(call?.body).not.toHaveProperty('disks')
})

test('each size inserts its machine type', async () => {
  const { calls, cloud } = fakeCompute(() => undefined)
  for (const size of ['small', 'medium', 'large'] as const)
    await cloud.create({ workspaceId, hostId, size, claimUrl, createKey })
  expect(calls.map((call) => call.body?.machineType)).toEqual([
    'zones/europe-west1-b/machineTypes/e2-standard-2',
    'zones/europe-west1-b/machineTypes/e2-standard-4',
    'zones/europe-west1-b/machineTypes/e2-standard-8',
  ])
})

test('an insert still running is waited for, and a retried insert of an existing instance answers the same machine', async () => {
  const running = fakeCompute((call) =>
    call.url.endsWith('/wait') ? done : { json: { name: 'operation-1', status: 'RUNNING' } },
  )
  expect(await running.cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })).toEqual({
    machineId: 'spyria-created-0b6f3c1e8f4a',
  })
  expect(running.calls.map((call) => [call.method, call.url.split('?')[0]])).toEqual([
    ['POST', `${zoneUrl}/instances`],
    ['POST', `${zoneUrl}/operations/operation-1/wait`],
  ])
  const retried = fakeCompute(() =>
    refused(409, 'alreadyExists', "The resource 'projects/project/zones/europe-west1-b/instances/x' already exists"),
  )
  expect(await retried.cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })).toEqual({
    machineId: 'spyria-created-0b6f3c1e8f4a',
  })
  expect(retried.calls).toHaveLength(1)
})

test('start, stop, resize and remove name the instance and wait for their operation', async () => {
  const { calls, cloud } = fakeCompute((call) =>
    call.url.endsWith('/wait') ? done : { json: { name: 'operation-1', status: 'PENDING' } },
  )
  await cloud.start('spyria-created-0b6f3c1e8f4a')
  await cloud.stop('spyria-created-0b6f3c1e8f4a')
  await cloud.resize('spyria-created-0b6f3c1e8f4a', 'large')
  await cloud.remove('spyria-created-0b6f3c1e8f4a')
  const instanceUrl = `${zoneUrl}/instances/spyria-created-0b6f3c1e8f4a`
  const wait = ['POST', `${zoneUrl}/operations/operation-1/wait`, undefined]
  expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
    ['POST', `${instanceUrl}/start`, undefined],
    wait,
    ['POST', `${instanceUrl}/stop`, undefined],
    wait,
    ['POST', `${instanceUrl}/setMachineType`, { machineType: 'zones/europe-west1-b/machineTypes/e2-standard-8' }],
    wait,
    ['DELETE', instanceUrl, undefined],
    wait,
  ])
})

test('an operation that ends in an error is a refusal', async () => {
  const { cloud } = fakeCompute(() => ({
    json: {
      name: 'operation-1',
      status: 'DONE',
      httpErrorStatusCode: 400,
      error: { errors: [{ code: 'INVALID_FIELD_VALUE', message: 'The instance must be stopped' }] },
    },
  }))
  const error = await errorOf(cloud.resize('spyria-created-0b6f3c1e8f4a', 'small'))
  expect(error).toBeInstanceOf(CloudRefused)
  expect((error as CloudRefused).message).toBe(
    'Compute Engine instances.setMachineType answered 400: INVALID_FIELD_VALUE: The instance must be stopped',
  )
})

test('removing an instance that no longer exists succeeds, any other refusal does not', async () => {
  const gone = fakeCompute(() => refused(404, 'notFound', "The resource 'instances/x' was not found"))
  expect(await errorOf(gone.cloud.remove('spyria-created-0b6f3c1e8f4a'))).toBeUndefined()
  expect(gone.calls).toHaveLength(1)
  const denied = fakeCompute(() => refused(403, 'forbidden', "Required 'compute.instances.delete' permission"))
  const error = await errorOf(denied.cloud.remove('spyria-created-0b6f3c1e8f4a'))
  expect(error).toBeInstanceOf(CloudRefused)
  expect((error as CloudRefused).status).toBe(403)
  expect((error as CloudRefused).message).toContain('forbidden')
})

test('a refused create names the Compute Engine reason, but never the cloud-init, the claim URL or the token', async () => {
  const { cloud } = fakeCompute((call) => {
    const [item] = (call.body?.metadata as { items: { value: string }[] } | undefined)?.items ?? []
    return refused(400, 'invalid', `Invalid value for field 'metadata': '${item?.value}', it reached ${claimUrl}`)
  })
  const error = await errorOf(cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey }))
  expect(error).toBeInstanceOf(CloudRefused)
  const message = (error as CloudRefused).message
  expect(message).toContain('Compute Engine instances.insert answered 400: invalid')
  for (const secret of [claimUrl, 'CLAIMCODE', userData, accessToken]) expect(message).not.toContain(secret)
})

test('a create whose operation fails hides the cloud-init and the claim URL too', async () => {
  const { cloud } = fakeCompute(() => ({
    json: {
      name: 'operation-1',
      status: 'DONE',
      httpErrorStatusCode: 403,
      error: { errors: [{ code: 'QUOTA_EXCEEDED', message: `Quota exceeded for a VM started with ${claimUrl}` }] },
    },
  }))
  const message = (
    (await errorOf(cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey }))) as CloudRefused
  ).message
  expect(message).toContain('Compute Engine instances.insert answered 403: QUOTA_EXCEEDED')
  expect(message).not.toContain('CLAIMCODE')
})

test('the state of an instance is read from its status, and an instance that is gone is missing', async () => {
  const expected: Record<string, MachinePowerState> = {
    RUNNING: 'running',
    TERMINATED: 'stopped',
    STOPPED: 'stopped',
    SUSPENDED: 'stopped',
    PROVISIONING: 'changing',
    STAGING: 'changing',
    STOPPING: 'changing',
    SUSPENDING: 'changing',
    REPAIRING: 'changing',
  }
  for (const [status, powerState] of Object.entries(expected)) {
    const { calls, cloud } = fakeCompute(() => ({ json: { name: 'spyria-created-0b6f3c1e8f4a', status } }))
    expect(await cloud.stateOf('spyria-created-0b6f3c1e8f4a')).toBe(powerState)
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ['GET', `${zoneUrl}/instances/spyria-created-0b6f3c1e8f4a`],
    ])
  }
  const gone = fakeCompute(() => refused(404, 'notFound', "The resource 'instances/x' was not found"))
  expect(await gone.cloud.stateOf('spyria-created-0b6f3c1e8f4a')).toBe('missing')
})

test('a refused state read is a refusal', async () => {
  const { cloud } = fakeCompute(() => refused(403, 'forbidden', "Required 'compute.instances.get' permission"))
  const error = await errorOf(cloud.stateOf('spyria-created-0b6f3c1e8f4a'))
  expect(error).toBeInstanceOf(CloudRefused)
  expect((error as CloudRefused).status).toBe(403)
  expect((error as CloudRefused).message).toContain('Compute Engine instances.get answered 403: forbidden')
})
