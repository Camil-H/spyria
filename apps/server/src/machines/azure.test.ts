import { expect, test } from 'bun:test'
import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { MachinePowerState } from '@spyria/runtime/server'
import { CloudRefused } from '../cloud/identity.ts'
import { type AzureMachineSettings, createAzureMachineCloud } from './azure.ts'
import type { MachineCloudContext } from './machine-context.ts'

type Call = { method: string; url: string; headers: Record<string, string>; body: Record<string, unknown> | undefined }
type Answer = { status?: number; json?: unknown }

const claimUrl = 'https://spyria.example.com/h/CLAIMCODE1234567'
const userData = `#cloud-config\nruncmd:\n  - spyria-host ${claimUrl}\n`
const workspaceId = 'workspace-1' as WorkspaceId
const hostId = '0b6f3c1e-8f4a-4d2b-9c71-5a2e8d9f0a11' as RuntimeHostId
const createKey = `${hostId}-1`
const name = 'spyria-created-0b6f3c1e8f4a'
const group = '/subscriptions/sub-1/resourceGroups/spyria-created-hosts'
const arm = `https://management.azure.com${group}/providers`
const machineId = `${group}/providers/Microsoft.Compute/virtualMachines/${name}`
const subnetId =
  '/subscriptions/sub-1/resourceGroups/spyria/providers/Microsoft.Network/virtualNetworks/spyria/subnets/runtime-hosts'
const networkSecurityGroupId =
  '/subscriptions/sub-1/resourceGroups/spyria/providers/Microsoft.Network/networkSecurityGroups/spyria-created-hosts'
const settings: AzureMachineSettings = {
  cloud: 'azure',
  subscription: 'sub-1',
  resourceGroup: 'spyria-created-hosts',
  location: 'westeurope',
  subnetId,
  networkSecurityGroupId,
  clientId: 'apps-client-id',
}
const tags = { 'spyria:created-host': 'spyria', 'spyria:workspace': 'workspace-1', 'spyria:host': hostId }
const notFound = { status: 404, json: { error: { code: 'ResourceNotFound', message: 'The resource was not found.' } } }
const succeeded = (id: string) => ({ json: { id, properties: { provisioningState: 'Succeeded' } } })

const fakeArm = (answer: (call: Call) => Answer | undefined) => {
  const calls: Call[] = []
  const identityCalls: string[] = []
  const fetchWith = async (url: string, init: RequestInit = {}) => {
    if (url.startsWith('http://identity.local')) {
      identityCalls.push(url)
      return Response.json({ access_token: 'arm-token' })
    }
    const call = {
      method: init.method ?? 'GET',
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    }
    calls.push(call)
    const { status = 200, json = {} } = answer(call) ?? {}
    return Response.json(json, { status })
  }
  const context: MachineCloudContext = {
    deployment: 'spyria',
    fetchWith,
    environment: { IDENTITY_ENDPOINT: 'http://identity.local/msi/token', IDENTITY_HEADER: 'identity-header' },
    userDataOf: async (url) => userData.replace(claimUrl, url),
    now: () => new Date('2026-12-19T10:00:00Z'),
  }
  const cloud = createAzureMachineCloud(settings, context, { intervalMilliseconds: 0, maximumPolls: 3 })
  return { calls, identityCalls, cloud }
}

const creating = (call: Call) => {
  if (call.method === 'GET') return notFound
  return succeeded(call.url.split('?')[0]?.replace('https://management.azure.com', '') ?? '')
}

const errorOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  )

test('a created host is its public IP, network interface and VM, named after the host, tagged and authorized by the apps identity', async () => {
  const { calls, identityCalls, cloud } = fakeArm(creating)
  expect(await cloud.create({ workspaceId, hostId, size: 'medium', claimUrl, createKey })).toEqual({ machineId })
  expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
    `GET ${arm}/Microsoft.Compute/virtualMachines/${name}?api-version=2024-07-01`,
    `PUT ${arm}/Microsoft.Network/publicIPAddresses/${name}?api-version=2024-05-01`,
    `PUT ${arm}/Microsoft.Network/networkInterfaces/${name}?api-version=2024-05-01`,
    `PUT ${arm}/Microsoft.Compute/virtualMachines/${name}?api-version=2024-07-01`,
  ])
  expect(new URL(identityCalls[0] ?? '').searchParams.get('client_id')).toBe('apps-client-id')
  for (const call of calls) expect(call.headers.authorization).toBe('Bearer arm-token')
  const [, publicIp, networkInterface, machine] = calls
  for (const call of [publicIp, networkInterface, machine]) {
    expect(call?.headers['content-type']).toBe('application/json')
    expect(call?.body).toMatchObject({ location: 'westeurope', tags })
  }
  expect(publicIp?.body).toMatchObject({
    sku: { name: 'Standard' },
    properties: { publicIPAllocationMethod: 'Static' },
  })
  expect(networkInterface?.body?.properties).toEqual({
    networkSecurityGroup: { id: networkSecurityGroupId },
    ipConfigurations: [
      {
        name: 'primary',
        properties: {
          primary: true,
          subnet: { id: subnetId },
          privateIPAllocationMethod: 'Dynamic',
          publicIPAddress: {
            id: `${group}/providers/Microsoft.Network/publicIPAddresses/${name}`,
            properties: { deleteOption: 'Delete' },
          },
        },
      },
    ],
  })
  const properties = machine?.body?.properties as {
    osProfile: { customData: string; linuxConfiguration: { ssh: { publicKeys: { keyData: string }[] } } }
  }
  expect(Buffer.from(properties.osProfile.customData, 'base64').toString()).toBe(userData)
  expect(properties.osProfile.linuxConfiguration.ssh.publicKeys[0]?.keyData).toStartWith(
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5',
  )
  expect(properties).toMatchObject({
    hardwareProfile: { vmSize: 'Standard_D4s_v5' },
    storageProfile: {
      imageReference: { publisher: 'Canonical', offer: 'ubuntu-24_04-lts', sku: 'server', version: 'latest' },
      osDisk: {
        name,
        createOption: 'FromImage',
        caching: 'ReadWrite',
        diskSizeGB: 100,
        managedDisk: { storageAccountType: 'Premium_LRS' },
        deleteOption: 'Delete',
      },
    },
    osProfile: {
      computerName: name,
      adminUsername: 'spyria',
      linuxConfiguration: { disablePasswordAuthentication: true },
    },
    networkProfile: {
      networkInterfaces: [
        {
          id: `${group}/providers/Microsoft.Network/networkInterfaces/${name}`,
          properties: { primary: true, deleteOption: 'Delete' },
        },
      ],
    },
  })
})

test('each size creates its VM size', async () => {
  const { calls, cloud } = fakeArm(creating)
  for (const size of ['small', 'medium', 'large'] as const)
    await cloud.create({ workspaceId, hostId, size, claimUrl, createKey })
  expect(
    calls
      .filter((call) => call.method === 'PUT' && call.url.includes('virtualMachines'))
      .map(
        (call) =>
          (call.body as { properties: { hardwareProfile: { vmSize: string } } }).properties.hardwareProfile.vmSize,
      ),
  ).toEqual(['Standard_D2s_v5', 'Standard_D4s_v5', 'Standard_D8s_v5'])
})

test('the network interface waits for its public IP, and the VM for its network interface, to be provisioned', async () => {
  const polled: string[] = []
  const { calls, cloud } = fakeArm((call) => {
    if (call.method === 'GET' && call.url.includes('virtualMachines')) return notFound
    if (call.method === 'GET') {
      polled.push(call.url)
      return { json: { properties: { provisioningState: polled.length === 1 ? 'Updating' : 'Succeeded' } } }
    }
    if (call.url.includes('virtualMachines')) return succeeded(machineId)
    return { status: 201, json: { properties: { provisioningState: 'Updating' } } }
  })
  await cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })
  expect(calls.map((call) => `${call.method} ${call.url.split('/providers/')[1]?.split('?')[0]}`)).toEqual([
    `GET Microsoft.Compute/virtualMachines/${name}`,
    `PUT Microsoft.Network/publicIPAddresses/${name}`,
    `GET Microsoft.Network/publicIPAddresses/${name}`,
    `GET Microsoft.Network/publicIPAddresses/${name}`,
    `PUT Microsoft.Network/networkInterfaces/${name}`,
    `GET Microsoft.Network/networkInterfaces/${name}`,
    `PUT Microsoft.Compute/virtualMachines/${name}`,
  ])
})

test('a public IP that fails to provision refuses the create before any VM is asked for', async () => {
  const { calls, cloud } = fakeArm((call) => {
    if (call.method === 'GET') return notFound
    return { status: 201, json: { properties: { provisioningState: 'Failed' } } }
  })
  const error = await errorOf(cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey }))
  expect(error).toBeInstanceOf(CloudRefused)
  expect(calls.some((call) => call.url.includes('networkInterfaces'))).toBe(false)
})

test('a retried create converges on the same names, and on a VM that exists answers with it untouched', async () => {
  const { calls, cloud } = fakeArm(creating)
  await cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })
  await cloud.create({
    workspaceId,
    hostId: '7d1e2f3a-0000-4000-8000-000000000000' as RuntimeHostId,
    size: 'small',
    claimUrl,
    createKey,
  })
  const putNames = calls
    .filter((call) => call.method === 'PUT')
    .map((call) => call.url.split('?')[0]?.split('/').at(-1))
  expect(putNames).toEqual([
    name,
    name,
    name,
    'spyria-created-7d1e2f3a0000',
    'spyria-created-7d1e2f3a0000',
    'spyria-created-7d1e2f3a0000',
  ])

  const existing = fakeArm(() => succeeded(machineId))
  expect(await existing.cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey })).toEqual({
    machineId,
  })
  expect(existing.calls.map((call) => call.method)).toEqual(['GET'])
})

test('start starts, stop deallocates and resize changes the VM size, in the created hosts group only', async () => {
  const { calls, cloud } = fakeArm(() => ({ status: 202 }))
  const elsewhere =
    '/subscriptions/sub-1/resourceGroups/spyria/providers/Microsoft.Compute/virtualMachines/spyria-runtime-host'
  await cloud.start(machineId)
  await cloud.stop(machineId)
  await cloud.resize(machineId, 'large')
  await cloud.stop(elsewhere)
  expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
    ['POST', `${arm}/Microsoft.Compute/virtualMachines/${name}/start?api-version=2024-07-01`, undefined],
    ['POST', `${arm}/Microsoft.Compute/virtualMachines/${name}/deallocate?api-version=2024-07-01`, undefined],
    [
      'PATCH',
      `${arm}/Microsoft.Compute/virtualMachines/${name}?api-version=2024-07-01`,
      { properties: { hardwareProfile: { vmSize: 'Standard_D8s_v5' } } },
    ],
    [
      'POST',
      `${arm}/Microsoft.Compute/virtualMachines/spyria-runtime-host/deallocate?api-version=2024-07-01`,
      undefined,
    ],
  ])
})

test('remove deletes the VM, waits for it to be gone, then any network interface, public IP or disk a failed create left', async () => {
  let machinePolls = 0
  const { calls, cloud } = fakeArm((call) => {
    if (call.method === 'DELETE' && call.url.includes('virtualMachines')) return { status: 202 }
    if (call.method === 'GET' && call.url.includes('virtualMachines')) {
      machinePolls += 1
      return machinePolls === 1 ? { json: { properties: { provisioningState: 'Deleting' } } } : notFound
    }
    if (call.url.includes('networkInterfaces')) return { status: 200 }
    return notFound
  })
  expect(await errorOf(cloud.remove(machineId))).toBeUndefined()
  expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
    `DELETE ${arm}/Microsoft.Compute/virtualMachines/${name}?api-version=2024-07-01`,
    `GET ${arm}/Microsoft.Compute/virtualMachines/${name}?api-version=2024-07-01`,
    `GET ${arm}/Microsoft.Compute/virtualMachines/${name}?api-version=2024-07-01`,
    `DELETE ${arm}/Microsoft.Network/networkInterfaces/${name}?api-version=2024-05-01`,
    `DELETE ${arm}/Microsoft.Network/publicIPAddresses/${name}?api-version=2024-05-01`,
    `DELETE ${arm}/Microsoft.Compute/disks/${name}?api-version=2024-07-01`,
  ])
})

test('removing a VM that no longer exists succeeds, any other refusal does not', async () => {
  const gone = fakeArm(() => notFound)
  expect(await errorOf(gone.cloud.remove(machineId))).toBeUndefined()
  const denied = fakeArm(() => ({
    status: 403,
    json: { error: { code: 'AuthorizationFailed', message: 'The client does not have authorization.' } },
  }))
  const error = await errorOf(denied.cloud.remove(machineId))
  expect(error).toBeInstanceOf(CloudRefused)
  expect((error as CloudRefused).status).toBe(403)
  expect((error as CloudRefused).message).toContain('AuthorizationFailed')
})

test('a refused create names the Azure error code, but never the cloud-init, the claim URL or the token', async () => {
  const { cloud } = fakeArm((call) => {
    if (call.method === 'GET') return notFound
    if (!call.url.includes('virtualMachines')) return succeeded('')
    const { customData } = (call.body as { properties: { osProfile: { customData: string } } }).properties.osProfile
    return {
      status: 400,
      json: {
        error: { code: 'InvalidParameter', message: `customData ${customData} is invalid, it reached ${claimUrl}` },
      },
    }
  })
  const error = await errorOf(cloud.create({ workspaceId, hostId, size: 'small', claimUrl, createKey }))
  expect(error).toBeInstanceOf(CloudRefused)
  const message = (error as CloudRefused).message
  expect(message).toContain('answered 400: InvalidParameter')
  for (const secret of [
    claimUrl,
    'CLAIMCODE',
    Buffer.from(userData).toString('base64'),
    'arm-token',
    'identity-header',
  ])
    expect(message).not.toContain(secret)
})

test('the state of a VM is read from the power state of its instance view, and a VM that is gone is missing', async () => {
  const expected: Record<string, MachinePowerState> = {
    'PowerState/running': 'running',
    'PowerState/deallocated': 'stopped',
    'PowerState/starting': 'changing',
    'PowerState/stopping': 'changing',
    'PowerState/deallocating': 'changing',
    'PowerState/stopped': 'changing',
  }
  for (const [code, powerState] of Object.entries(expected)) {
    const { calls, cloud } = fakeArm(() => ({
      json: { statuses: [{ code: 'ProvisioningState/succeeded' }, { code }] },
    }))
    expect(await cloud.stateOf(machineId)).toBe(powerState)
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET ${arm}/Microsoft.Compute/virtualMachines/${name}/instanceView?api-version=2024-07-01`,
    ])
  }
  const gone = fakeArm(() => notFound)
  expect(await gone.cloud.stateOf(machineId)).toBe('missing')
})

test('a refused state read is a refusal', async () => {
  const { cloud } = fakeArm(() => ({
    status: 403,
    json: { error: { code: 'AuthorizationFailed', message: 'The client does not have authorization.' } },
  }))
  const error = await errorOf(cloud.stateOf(machineId))
  expect(error).toBeInstanceOf(CloudRefused)
  expect((error as CloudRefused).status).toBe(403)
  expect((error as CloudRefused).message).toContain('AuthorizationFailed')
})
