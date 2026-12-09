import { replaceOwnBinary } from './cli-binary.ts'
import { type Cloud, clouds, setupCloud } from './cloud.ts'
import { removeCloud } from './cloud-remove.ts'
import { cloudUpgrade } from './cloud-upgrade.ts'
import { backup, doctor, installFolderOf, installIn, printSetupLink, restore, upgrade } from './commands.ts'
import { runCompose } from './compose.ts'
import { composeArgumentsOf, type Flags } from './flags.ts'
import { cliVersion } from './release.ts'
import { setup } from './setup.ts'
import { say } from './terminal.ts'
import { serveUpdater } from './updater.ts'

const upgradeOnThisMachine = async (folder: string, flags: Flags) => {
  const version = await upgrade(folder, flags)
  if (cliVersion === 'dev' || version === cliVersion || process.env.SPYRIA_UPGRADE_STATUS) return
  await replaceOwnBinary(version).then(
    () => say.success(`The spyria tool is now the one of ${version}`),
    (error: Error) => say.warn(`${error.message}. Install the one of ${version} with install.sh.`),
  )
}

export const commandsOf = (flags: Flags, commandLine: readonly string[]): Record<string, () => unknown> => {
  const folder = installFolderOf(flags)
  return {
    setup: () => {
      const cloud = flags.values.cloud
      if (cloud === undefined) return setup(flags)
      if (!clouds.includes(cloud as Cloud)) throw new Error('--cloud is aws, azure or gcp')
      return setupCloud(flags, cloud as Cloud)
    },
    remove: () => {
      const cloud = flags.values.cloud
      if (!clouds.includes(cloud as Cloud)) throw new Error('spyria remove takes --cloud aws, azure or gcp')
      return removeCloud(flags, cloud as Cloud)
    },
    upgrade: () => upgradeOnThisMachine(installIn(folder), flags),
    updater: () => serveUpdater(),
    'cloud-upgrade': () => {
      const [, cloud, version] = flags.positionals
      if (!clouds.includes(cloud as Cloud)) throw new Error('spyria cloud-upgrade takes aws, azure or gcp')
      return cloudUpgrade(cloud as Cloud, version, flags.values.from)
    },
    backup: () => backup(installIn(folder), flags),
    restore: () => restore(installIn(folder), flags),
    doctor: () => {
      if (!doctor(installIn(folder))) process.exitCode = 1
    },
    'setup-link': () => printSetupLink(installIn(folder)),
    version: () => console.log(cliVersion),
    compose: () => {
      process.exitCode =
        runCompose(installIn(folder), composeArgumentsOf(commandLine.slice(commandLine.indexOf('compose') + 1))) ?? 1
    },
  }
}
