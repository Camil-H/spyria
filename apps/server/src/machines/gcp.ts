import type { MachineCloud, MachinePowerState, MachineSize } from '@spyria/runtime/server'
import { CloudRefused, gcpAuthorizationOf } from '../cloud/identity.ts'
import { type MachineCloudContext, machineNameOf } from './machine-context.ts'

export type GcpMachineSettings = { cloud: 'gcp'; project: string; zone: string; instanceTemplate: string }

type GceError = { code?: number; message?: string; errors?: { reason?: string; code?: string; message?: string }[] }
type Operation = {
  name: string
  status?: string
  httpErrorStatusCode?: number
  error?: { errors?: { code?: string; message?: string }[] }
}
type Instance = { status?: string }

export const gcpMachineTypes: Record<MachineSize, string> = {
  small: 'e2-standard-2',
  medium: 'e2-standard-4',
  large: 'e2-standard-8',
}
export const createdHostLabel = 'spyria-created-host'
const computeApi = 'https://compute.googleapis.com/compute/v1'
const maximumMessageLength = 300
const maximumOperationWaits = 15
const powerStates: Record<string, MachinePowerState> = {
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

const withoutSecrets = (text: string, secrets: string[]) =>
  secrets.filter(Boolean).reduce((redacted, secret) => redacted.replaceAll(secret, '[hidden]'), text)

class GceRefused extends CloudRefused {
  constructor(
    action: string,
    status: number,
    readonly reason: string,
    message: string,
  ) {
    super(`Compute Engine ${action}`, status, `${reason}: ${message}`.slice(0, maximumMessageLength))
  }
}

export const createGcpMachineCloud = (settings: GcpMachineSettings, context: MachineCloudContext): MachineCloud => {
  const zoneUrl = `${computeApi}/projects/${encodeURIComponent(settings.project)}/zones/${encodeURIComponent(settings.zone)}`
  const instanceUrl = (machineId: string) => `${zoneUrl}/instances/${encodeURIComponent(machineId)}`
  const machineTypeOf = (size: MachineSize) => `zones/${settings.zone}/machineTypes/${gcpMachineTypes[size]}`

  const compute = async <Answer>(
    action: string,
    url: string,
    { method = 'POST', body, secrets = [] }: { method?: string; body?: object; secrets?: string[] } = {},
  ) => {
    const { authorization } = await gcpAuthorizationOf(context.fetchWith)
    const response = await context.fetchWith(url, {
      method,
      headers: { authorization, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (response.ok) return (text ? JSON.parse(text) : {}) as Answer
    const error = ((): GceError => {
      try {
        return (JSON.parse(text) as { error?: GceError }).error ?? {}
      } catch {
        return {}
      }
    })()
    throw new GceRefused(
      action,
      response.status,
      error.errors?.[0]?.reason ?? 'unknown',
      withoutSecrets(error.message ?? '', secrets),
    )
  }

  const finished = async (action: string, operation: Operation, secrets: string[] = []) => {
    let current = operation
    for (let wait = 0; current.status !== 'DONE' && wait < maximumOperationWaits; wait++)
      current = await compute<Operation>(action, `${zoneUrl}/operations/${encodeURIComponent(current.name)}/wait`)
    if (current.status !== 'DONE')
      throw new GceRefused(action, 504, 'operationRunning', `Operation ${current.name} is still running`)
    const [failure] = current.error?.errors ?? []
    if (failure)
      throw new GceRefused(
        action,
        current.httpErrorStatusCode ?? 500,
        failure.code ?? 'unknown',
        withoutSecrets(failure.message ?? '', secrets),
      )
  }

  const operated = async (action: string, url: string, body?: object) =>
    finished(action, await compute<Operation>(action, url, { body }))

  return {
    create: async ({ workspaceId, hostId, size, claimUrl }) => {
      const userData = await context.userDataOf(claimUrl)
      const secrets = [claimUrl, userData]
      const name = machineNameOf(context.deployment, hostId)
      const query = new URLSearchParams({ sourceInstanceTemplate: settings.instanceTemplate })
      const inserted = await compute<Operation>('instances.insert', `${zoneUrl}/instances?${query}`, {
        body: {
          name,
          machineType: machineTypeOf(size),
          metadata: {
            items: [
              { key: 'user-data', value: userData },
              { key: 'block-project-ssh-keys', value: 'true' },
              { key: 'enable-oslogin', value: 'TRUE' },
            ],
          },
          labels: { [createdHostLabel]: context.deployment, 'spyria-workspace': workspaceId, 'spyria-host': hostId },
        },
        secrets,
      }).catch((error: unknown) => {
        if (error instanceof GceRefused && error.status === 409) return undefined
        throw error
      })
      if (inserted) await finished('instances.insert', inserted, secrets)
      return { machineId: name }
    },
    start: (machineId) => operated('instances.start', `${instanceUrl(machineId)}/start`),
    stop: (machineId) => operated('instances.stop', `${instanceUrl(machineId)}/stop`),
    resize: (machineId, size) =>
      operated('instances.setMachineType', `${instanceUrl(machineId)}/setMachineType`, {
        machineType: machineTypeOf(size),
      }),
    remove: async (machineId) => {
      const deleted = await compute<Operation>('instances.delete', instanceUrl(machineId), { method: 'DELETE' }).catch(
        (error: unknown) => {
          if (error instanceof GceRefused && error.status === 404) return undefined
          throw error
        },
      )
      if (deleted) await finished('instances.delete', deleted)
    },
    stateOf: async (machineId) => {
      const instance = await compute<Instance>('instances.get', instanceUrl(machineId), { method: 'GET' }).catch(
        (error: unknown) => {
          if (error instanceof GceRefused && error.status === 404) return undefined
          throw error
        },
      )
      if (!instance) return 'missing'
      return powerStates[instance.status ?? ''] ?? 'changing'
    },
  }
}
