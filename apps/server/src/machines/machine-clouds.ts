import { type MachineCloud, MachineRefused } from '@spyria/runtime/server'
import { CloudIdentityMissing, CloudRefused, type Environment, type Fetch } from '../cloud/identity.ts'
import { type AwsMachineSettings, createAwsMachineCloud } from './aws.ts'
import { type AzureMachineSettings, createAzureMachineCloud } from './azure.ts'
import { cloudInitTemplate, renderCloudInit } from './cloud-init.ts'
import { createGcpMachineCloud, type GcpMachineSettings } from './gcp.ts'
import type { MachineCloudContext } from './machine-context.ts'

export type MachineCloudSettings = AwsMachineSettings | AzureMachineSettings | GcpMachineSettings

const asMachineRefused = <Result>(work: Promise<Result>) =>
  work.catch((error: unknown) => {
    if (error instanceof CloudRefused) throw new MachineRefused(error.message)
    if (error instanceof CloudIdentityMissing) throw new MachineRefused(error.message)
    throw error
  })

const refusalsTyped = (cloud: MachineCloud): MachineCloud => ({
  create: (request) => asMachineRefused(cloud.create(request)),
  start: (machineId) => asMachineRefused(cloud.start(machineId)),
  stop: (machineId) => asMachineRefused(cloud.stop(machineId)),
  resize: (machineId, size) => asMachineRefused(cloud.resize(machineId, size)),
  remove: (machineId) => asMachineRefused(cloud.remove(machineId)),
  stateOf: (machineId) => asMachineRefused(cloud.stateOf(machineId)),
})

export const createMachineCloud = (
  settings: MachineCloudSettings,
  {
    deployment,
    hostImage,
    fetchWith = fetch,
    environment = process.env,
    now = () => new Date(),
  }: { deployment: string; hostImage: string; fetchWith?: Fetch; environment?: Environment; now?: () => Date },
): MachineCloud => {
  const context: MachineCloudContext = {
    deployment,
    fetchWith,
    environment,
    now,
    userDataOf: async (claimUrl) =>
      renderCloudInit(await cloudInitTemplate(), { name: deployment, claim_url: claimUrl, host_image: hostImage }),
  }
  if (settings.cloud === 'aws') return refusalsTyped(createAwsMachineCloud(settings, context))
  if (settings.cloud === 'azure') return refusalsTyped(createAzureMachineCloud(settings, context))
  return refusalsTyped(createGcpMachineCloud(settings, context))
}
