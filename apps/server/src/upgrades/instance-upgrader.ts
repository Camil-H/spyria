import { createCloudUpgrader, type UpgradeJob } from './cloud-upgrader.ts'
import { createComposeUpgrader } from './compose-upgrader.ts'
import type { Upgrader } from './upgrader.ts'

type UpgraderEnvironment = Record<string, string | undefined>

export const instanceUpgraderOf = (
  { SPYRIA_UPGRADE_JOB: job, SPYRIA_UPDATER_URL: url, SPYRIA_UPDATER_TOKEN: token }: UpgraderEnvironment,
  { servesOneOrganization }: { servesOneOrganization: boolean },
): Upgrader | undefined => {
  if (!servesOneOrganization) return undefined
  if (job) return createCloudUpgrader(JSON.parse(job) as UpgradeJob)
  return url && token ? createComposeUpgrader({ url, token }) : undefined
}
