import { type CreatedHostSettings, claimCodeFromBytes } from '@spyria/runtime/server'
import { createMachineCloud, type MachineCloudSettings } from './machine-clouds.ts'

type Environment = Record<string, string | undefined>
type Instance = { deployment: string; hostImage?: string; origin: string; tokenSecret: string }

const claimKeyPurpose = 'created-host-claim'

export const claimCodeOfCreatedHosts = (tokenSecret: string) => {
  const key = crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(`${tokenSecret}:${claimKeyPurpose}`),
    { name: 'HMAC', hash: 'SHA-384' },
    false,
    ['sign'],
  )
  return async ({ workspaceId, hostId }: { workspaceId: string; hostId: string }) =>
    claimCodeFromBytes(
      new Uint8Array(await crypto.subtle.sign('HMAC', await key, new TextEncoder().encode(`${workspaceId}:${hostId}`))),
    )
}

export const createdHostLimitOf = (value: string | undefined) => {
  const limit = Number(value ?? 0)
  if (!Number.isInteger(limit) || limit < 0) throw new Error('SPYRIA_CREATED_HOSTS must be a whole number, 0 or more')
  return limit
}

export const createdHostSettingsOf = (
  { SPYRIA_MACHINE_CLOUD: machineCloud, SPYRIA_CREATED_HOSTS: limit }: Environment,
  { deployment, hostImage, origin, tokenSecret }: Instance,
): CreatedHostSettings | undefined => {
  const createdHostLimit = createdHostLimitOf(limit)
  if (!machineCloud || createdHostLimit === 0) return undefined
  if (!hostImage)
    throw new Error('SPYRIA_MACHINE_CLOUD needs a release of Spyria, whose host image a created host runs')
  return {
    machineCloud: createMachineCloud(JSON.parse(machineCloud) as MachineCloudSettings, { deployment, hostImage }),
    createdHostLimit,
    origin,
    claimCodeOf: claimCodeOfCreatedHosts(tokenSecret),
  }
}
