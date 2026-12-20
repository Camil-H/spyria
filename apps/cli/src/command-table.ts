import { replaceOwnBinary } from './cli-binary.ts'
import { type Cloud, clouds, operatorSettingsInCloud, setupCloud } from './cloud.ts'
import { removeCloud } from './cloud-remove.ts'
import { cloudUpgrade } from './cloud-upgrade.ts'
import {
  backup,
  doctor,
  installFolderOf,
  installIn,
  operatorSettingsIn,
  printSetupLink,
  restore,
  upgrade,
} from './commands.ts'
import { runCompose } from './compose.ts'
import { composeArgumentsOf, type Flags } from './flags.ts'
import { listOperatorLog, operatorLogLinesOf } from './operator-log.ts'
import { planDescriptionOf } from './plan-description.ts'
import { cliVersion } from './release.ts'
import { setup } from './setup.ts'
import { questionOf, say } from './terminal.ts'
import { serveUpdater } from './updater.ts'
import {
  issueWorkspaceLink,
  listWorkspaceLinks,
  revokeWorkspaceLink,
  workspaceLinkCommandOf,
  workspaceLinkLinesOf,
} from './workspace-link.ts'
import { setWorkspacePlan, workspacePlanRequestOf } from './workspace-plan.ts'
import { resumeWorkspace, suspendWorkspace } from './workspace-suspension.ts'
import { listWorkspaces, removeWorkspace, workspaceIdOf, workspaceLinesOf, workspaceRemovalOf } from './workspaces.ts'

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
  const operatorSettings = async (options: { forNewWorkspace?: boolean } = {}) => {
    const cloud = flags.values.cloud
    if (cloud === undefined) return operatorSettingsIn(installIn(folder), options)
    if (!clouds.includes(cloud as Cloud)) throw new Error('--cloud is aws, azure or gcp')
    return operatorSettingsInCloud(flags, cloud as Cloud, undefined, options)
  }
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
    'workspace-link': async () => {
      const command = workspaceLinkCommandOf(flags)
      if (command.kind === 'revoke') return say.success(await revokeWorkspaceLink(command.link))
      if (command.kind === 'list') {
        for (const line of workspaceLinkLinesOf(await listWorkspaceLinks(await operatorSettings()))) console.log(line)
        return
      }
      const { link, expiresAt } = await issueWorkspaceLink(
        await operatorSettings({ forNewWorkspace: true }),
        command.note,
      )
      console.log(link)
      say.note(
        `It creates one workspace, once, until ${expiresAt.toISOString()}. To revoke it: spyria workspace-link --revoke '<link>'`,
      )
    },
    workspaces: async () => {
      for (const line of workspaceLinesOf(await listWorkspaces(await operatorSettings()))) console.log(line)
    },
    'workspace-remove': async () => {
      const request = workspaceRemovalOf(flags)
      const { name, releasedDomains, purgeAt, archive } = await removeWorkspace(await operatorSettings(), request, {
        confirmedName: (question) => prompt(questionOf(question)) ?? '',
        report: say.step,
      })
      say.success(
        `${name} is removed: its data is erased from this Spyria from ${purgeAt}, once its runtimes have stopped`,
      )
      if (releasedDomains.length > 0)
        say.note(`Released ${releasedDomains.join(', ')}, which another workspace can now claim`)
      say.note(`Hand ${request.archivePath} to its organization, then delete it from this machine`)
      say.note(
        `The operator log records the removal with the archive's SHA-256, ${archive.sha256}: spyria operator-log`,
      )
    },
    'workspace-suspend': async () => {
      const { name, isNewlySuspended } = await suspendWorkspace(await operatorSettings(), workspaceIdOf(flags), {
        confirmedName: (question) => prompt(questionOf(question)) ?? '',
        report: say.step,
      })
      say.success(
        isNewlySuspended
          ? `${name} is suspended: nobody can sign in, its runtimes and created hosts stop, and nothing is erased`
          : `${name} was already suspended`,
      )
    },
    'workspace-resume': async () => {
      const { name, wasSuspended } = await resumeWorkspace(await operatorSettings(), workspaceIdOf(flags))
      say.success(
        wasSuspended
          ? `${name} is back on: its members can sign in again, and its held work runs`
          : `${name} was not suspended`,
      )
    },
    'workspace-plan': async () => {
      const request = workspacePlanRequestOf(flags)
      const { name } = await setWorkspacePlan(await operatorSettings(), request)
      say.success(`${name} is now on ${planDescriptionOf(request.plan, request.includedRuntimeHours)}`)
    },
    'operator-log': async () => {
      for (const line of operatorLogLinesOf(await listOperatorLog(await operatorSettings()))) console.log(line)
    },
    version: () => console.log(cliVersion),
    compose: () => {
      process.exitCode =
        runCompose(installIn(folder), composeArgumentsOf(commandLine.slice(commandLine.indexOf('compose') + 1))) ?? 1
    },
  }
}
