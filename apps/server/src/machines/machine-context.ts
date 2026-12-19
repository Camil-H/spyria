import type { Environment, Fetch } from '../cloud/identity.ts'

export type MachineCloudContext = {
  deployment: string
  fetchWith: Fetch
  environment: Environment
  userDataOf: (claimUrl: string) => Promise<string>
  now: () => Date
}

const hostIdLength = 12

export const machineNameOf = (deployment: string, hostId: string) =>
  `${deployment}-created-${hostId.replaceAll('-', '').toLowerCase().slice(0, hostIdLength)}`
