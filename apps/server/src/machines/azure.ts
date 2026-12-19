import { generateKeyPairSync } from 'node:crypto'
import type { MachineCloud, MachinePowerState, MachineSize } from '@spyria/runtime/server'
import { azureAuthorizationOf, CloudRefused } from '../cloud/identity.ts'
import { type MachineCloudContext, machineNameOf } from './machine-context.ts'

export type AzureMachineSettings = {
  cloud: 'azure'
  subscription: string
  resourceGroup: string
  location: string
  subnetId: string
  networkSecurityGroupId: string
  clientId: string
}

export type AzurePolling = { intervalMilliseconds: number; maximumPolls: number }

type ResourceAnswer = { id?: string; properties?: { provisioningState?: string } }
type InstanceView = { statuses?: { code?: string }[] }

export const azureVmSizes: Record<MachineSize, string> = {
  small: 'Standard_D2s_v5',
  medium: 'Standard_D4s_v5',
  large: 'Standard_D8s_v5',
}
export const createdHostTag = 'spyria:created-host'
const resourceTypes = {
  machine: 'Microsoft.Compute/virtualMachines',
  disk: 'Microsoft.Compute/disks',
  networkInterface: 'Microsoft.Network/networkInterfaces',
  publicIp: 'Microsoft.Network/publicIPAddresses',
} as const
type ResourceType = (typeof resourceTypes)[keyof typeof resourceTypes]
const computeApiVersion = '2024-07-01'
const networkApiVersion = '2024-05-01'
const adminUsername = 'spyria'
const maximumMessageLength = 300
const powerStates: Record<string, MachinePowerState> = {
  'PowerState/running': 'running',
  'PowerState/deallocated': 'stopped',
  'PowerState/starting': 'changing',
  'PowerState/stopping': 'changing',
  'PowerState/deallocating': 'changing',
  'PowerState/stopped': 'changing',
}
const defaultPolling: AzurePolling = { intervalMilliseconds: 5000, maximumPolls: 120 }

const withoutSecrets = (text: string, secrets: string[]) =>
  secrets.filter(Boolean).reduce((redacted, secret) => redacted.replaceAll(secret, '[hidden]'), text)

class AzureRefused extends CloudRefused {
  constructor(
    what: string,
    status: number,
    readonly code: string,
    message: string,
  ) {
    super(`Azure ${what}`, status, `${code}: ${message}`.slice(0, maximumMessageLength))
  }
}

const armErrorOf = (text: string) => {
  try {
    return (JSON.parse(text) as { error?: { code?: string; message?: string } }).error
  } catch {
    return undefined
  }
}

const goneOnNotFound = (error: unknown) => {
  if (error instanceof AzureRefused && error.status === 404) return undefined
  throw error
}

const sshField = (bytes: Buffer) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

const unusedLoginKey = () => {
  const { x = '' } = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' })
  const keyType = 'ssh-ed25519'
  return `${keyType} ${Buffer.concat([sshField(Buffer.from(keyType)), sshField(Buffer.from(x, 'base64url'))]).toString('base64')}`
}

export const createAzureMachineCloud = (
  settings: AzureMachineSettings,
  context: MachineCloudContext,
  polling: AzurePolling = defaultPolling,
): MachineCloud => {
  const groupId = `/subscriptions/${settings.subscription}/resourceGroups/${settings.resourceGroup}`
  const idOf = (type: ResourceType, name: string) => `${groupId}/providers/${type}/${name}`
  const apiVersionOf = (type: ResourceType) =>
    type.startsWith('Microsoft.Compute') ? computeApiVersion : networkApiVersion
  const urlOf = (type: ResourceType, name: string, action = '') =>
    `https://management.azure.com${idOf(type, name)}${action}?api-version=${apiVersionOf(type)}`
  const nameOf = (machineId: string) => machineId.split('/').at(-1) ?? ''

  const arm = async (
    method: string,
    url: string,
    what: string,
    { body, secrets = [] }: { body?: object; secrets?: string[] } = {},
  ) => {
    const headers = {
      ...(await azureAuthorizationOf(context.fetchWith, context.environment, settings.clientId)),
      ...(body && { 'content-type': 'application/json' }),
    }
    const response = await context.fetchWith(url, { method, headers, ...(body && { body: JSON.stringify(body) }) })
    if (response.ok) return response
    const text = await response.text()
    const error = armErrorOf(text)
    throw new AzureRefused(
      what,
      response.status,
      error?.code || 'UnknownError',
      withoutSecrets(error?.message ?? text, secrets),
    )
  }
  const resourceOf = async (type: ResourceType, name: string) =>
    (await (await arm('GET', urlOf(type, name), `GET ${type}`)).json()) as ResourceAnswer

  const provisioned = async (type: ResourceType, name: string, answer: ResourceAnswer) => {
    let state = answer.properties?.provisioningState
    for (let poll = 0; state !== 'Succeeded'; poll += 1) {
      if (state === 'Failed' || state === 'Canceled' || poll >= polling.maximumPolls)
        throw new AzureRefused(`PUT ${type}`, 200, 'ProvisioningNotSucceeded', `provisioning state ${state}`)
      await Bun.sleep(polling.intervalMilliseconds)
      state = (await resourceOf(type, name)).properties?.provisioningState
    }
  }
  const put = async (type: ResourceType, name: string, body: object, secrets: string[] = []) =>
    (await (await arm('PUT', urlOf(type, name), `PUT ${type}`, { body, secrets })).json()) as ResourceAnswer
  const putProvisioned = async (type: ResourceType, name: string, body: object) =>
    provisioned(type, name, await put(type, name, body))

  const deleted = async (type: ResourceType, name: string) => {
    const response = await arm('DELETE', urlOf(type, name), `DELETE ${type}`).catch(goneOnNotFound)
    if (response?.status !== 202) return
    for (let poll = 0; await resourceOf(type, name).catch(goneOnNotFound); poll += 1) {
      if (poll >= polling.maximumPolls)
        throw new AzureRefused(`DELETE ${type}`, 202, 'DeletionNotFinished', `${type} is still being deleted`)
      await Bun.sleep(polling.intervalMilliseconds)
    }
  }

  return {
    create: async ({ workspaceId, hostId, size, claimUrl }) => {
      const name = machineNameOf(context.deployment, hostId)
      const existing = await resourceOf(resourceTypes.machine, name).catch(goneOnNotFound)
      if (existing) return { machineId: existing.id ?? idOf(resourceTypes.machine, name) }
      const placed = {
        location: settings.location,
        tags: { [createdHostTag]: context.deployment, 'spyria:workspace': workspaceId, 'spyria:host': hostId },
      }
      await putProvisioned(resourceTypes.publicIp, name, {
        ...placed,
        sku: { name: 'Standard' },
        properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4' },
      })
      await putProvisioned(resourceTypes.networkInterface, name, {
        ...placed,
        properties: {
          networkSecurityGroup: { id: settings.networkSecurityGroupId },
          ipConfigurations: [
            {
              name: 'primary',
              properties: {
                primary: true,
                subnet: { id: settings.subnetId },
                privateIPAllocationMethod: 'Dynamic',
                publicIPAddress: { id: idOf(resourceTypes.publicIp, name), properties: { deleteOption: 'Delete' } },
              },
            },
          ],
        },
      })
      const userData = await context.userDataOf(claimUrl)
      const customData = Buffer.from(userData).toString('base64')
      const machine = await put(
        resourceTypes.machine,
        name,
        {
          ...placed,
          properties: {
            hardwareProfile: { vmSize: azureVmSizes[size] },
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
              adminUsername,
              customData,
              linuxConfiguration: {
                disablePasswordAuthentication: true,
                ssh: {
                  publicKeys: [{ path: `/home/${adminUsername}/.ssh/authorized_keys`, keyData: unusedLoginKey() }],
                },
              },
            },
            networkProfile: {
              networkInterfaces: [
                {
                  id: idOf(resourceTypes.networkInterface, name),
                  properties: { primary: true, deleteOption: 'Delete' },
                },
              ],
            },
          },
        },
        [claimUrl, userData, customData],
      )
      return { machineId: machine.id ?? idOf(resourceTypes.machine, name) }
    },
    start: async (machineId) => {
      await arm('POST', urlOf(resourceTypes.machine, nameOf(machineId), '/start'), 'POST start')
    },
    stop: async (machineId) => {
      await arm('POST', urlOf(resourceTypes.machine, nameOf(machineId), '/deallocate'), 'POST deallocate')
    },
    resize: async (machineId, size) => {
      await arm('PATCH', urlOf(resourceTypes.machine, nameOf(machineId)), `PATCH ${resourceTypes.machine}`, {
        body: { properties: { hardwareProfile: { vmSize: azureVmSizes[size] } } },
      })
    },
    remove: async (machineId) => {
      const name = nameOf(machineId)
      for (const type of [
        resourceTypes.machine,
        resourceTypes.networkInterface,
        resourceTypes.publicIp,
        resourceTypes.disk,
      ])
        await deleted(type, name)
    },
    stateOf: async (machineId) => {
      const view = (await arm(
        'GET',
        urlOf(resourceTypes.machine, nameOf(machineId), '/instanceView'),
        'GET instanceView',
      )
        .then((response) => response.json())
        .catch(goneOnNotFound)) as InstanceView | undefined
      if (!view) return 'missing'
      const powerState = view.statuses?.find((status) => status.code?.startsWith('PowerState/'))?.code ?? ''
      return powerStates[powerState] ?? 'changing'
    },
  }
}
