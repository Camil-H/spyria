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

const maximumAnswerLength = 300

export const withoutSecrets = (text: string, secrets: string[]) =>
  secrets.filter(Boolean).reduce((redacted, secret) => redacted.replaceAll(secret, '[hidden]'), text)

export const refusedAnswerOf = (code: string, message: string) => `${code}: ${message}`.slice(0, maximumAnswerLength)
