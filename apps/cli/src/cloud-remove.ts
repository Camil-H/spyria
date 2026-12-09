import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  assertOpenTofuIn,
  type Cloud,
  type CommandRunner,
  cloudNames,
  commandRunner,
  markedCloudOf,
  signInTo,
  tfVariablesFrom,
} from './cloud.ts'
import { type Clock, realClock, waitUntil } from './cloud-https.ts'
import { hasOwnBackend, type StateBackend, stateFileName } from './cloud-state.ts'
import { installFolderOf } from './commands.ts'
import type { Flags } from './flags.ts'
import { questionOf, say } from './terminal.ts'

type StateResource = { address: string; mode: string; type: string; values: Record<string, unknown> }
type StateModule = { resources?: StateResource[]; child_modules?: StateModule[] }

export type Tofu = { run: (args: string[]) => boolean; read: (args: string[]) => string | undefined }

export type RemovalTools = {
  runner?: CommandRunner
  tofuIn?: (folder: string) => Tofu
  clock?: Clock
  answerTo?: (question: string) => string
}

type Removal = {
  resources: StateResource[]
  variables: Record<string, unknown>
  keepsBackups: boolean
  runner: CommandRunner
  tofu: Tofu
  clock: Clock
}

export const googlePeeringWait = 60 * 60_000
export const googleAddressWait = 3 * 60 * 60_000
const googleInterval = 60_000

const removalTimes: Record<Cloud, string> = {
  aws: 'about 20 minutes',
  azure: 'about 30 minutes',
  gcp: 'one to three hours, since Google releases the network addresses of a deleted service only after one to two hours',
}

const tofuOf = (folder: string): Tofu => ({
  run: (args) =>
    Bun.spawnSync(['tofu', ...args], { cwd: folder, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
      .exitCode === 0,
  read: (args) => {
    const result = Bun.spawnSync(['tofu', ...args], { cwd: folder, stdout: 'pipe', stderr: 'inherit' })
    return result.exitCode === 0 ? result.stdout.toString() : undefined
  },
})

const answerOf = (question: string) => prompt(questionOf(question)) ?? ''

const managedResourcesOf = (module: StateModule | undefined): StateResource[] =>
  module
    ? [
        ...(module.resources ?? []).filter((resource) => resource.mode === 'managed'),
        ...(module.child_modules ?? []).flatMap(managedResourcesOf),
      ]
    : []

const deployedResourcesOf = (tofu: Tofu) => {
  const shown = tofu.read(['show', '-json'])
  if (shown === undefined) throw new Error('tofu show failed: the message above says why')
  return managedResourcesOf((JSON.parse(shown) as { values?: { root_module?: StateModule } }).values?.root_module)
}

const resourceOf = (resources: StateResource[], type: string) => resources.find((resource) => resource.type === type)
const textOf = (value: unknown) => (typeof value === 'string' ? value : '')

const mustRun = (runner: CommandRunner, command: string[], what: string) => {
  if (!runner.runInTerminal(command)) throw new Error(`${what} failed: the command above says why`)
}

const destroy = (tofu: Tofu, cloud: Cloud, targets: string[] = []) => {
  if (!tofu.run(['destroy', '-input=false', '-auto-approve', ...targets.map((address) => `-target=${address}`)]))
    throw new Error(
      `tofu destroy failed: fix the cause shown above and run spyria remove --cloud ${cloud} again; it picks up where it stopped`,
    )
}

const removeFromAws = ({ resources, variables, keepsBackups, runner, tofu }: Removal) => {
  const region = textOf(variables.region)
  const database = resourceOf(resources, 'aws_db_instance')
  if (database?.values.deletion_protection === true) {
    say.step('Turning off the deletion protection of the database')
    mustRun(
      runner,
      [
        ...['aws', 'rds', 'modify-db-instance', '--region', region],
        ...['--db-instance-identifier', textOf(database.values.identifier)],
        ...['--no-deletion-protection', '--apply-immediately', '--output', 'none'],
      ],
      'Turning off the deletion protection of the database',
    )
  }
  if (resources.length > 0) destroy(tofu, 'aws')
  if (keepsBackups) return
  const snapshot = textOf(database?.values.final_snapshot_identifier) || 'spyria-final'
  const ofSnapshot = ['--region', region, '--db-snapshot-identifier', snapshot]
  if (!runner.succeeds(['aws', 'rds', 'describe-db-snapshots', ...ofSnapshot])) return
  say.step(`Deleting the final backup of the database, ${snapshot}, once RDS has finished it`)
  mustRun(runner, ['aws', 'rds', 'wait', 'db-snapshot-available', ...ofSnapshot], 'Waiting for the final backup')
  mustRun(runner, ['aws', 'rds', 'delete-db-snapshot', ...ofSnapshot, '--output', 'none'], 'Deleting the final backup')
}

const holdsGoogleNetwork = (resource: StateResource) =>
  ['google_compute_network', 'google_compute_subnetwork', 'google_service_networking_connection'].includes(
    resource.type,
  ) ||
  (resource.type === 'google_compute_global_address' && resource.values.purpose === 'VPC_PEERING')

const googlePeering = 'servicenetworking-googleapis-com'

const releaseGoogleNetwork = async ({ resources, variables, runner, clock }: Removal) => {
  const project = textOf(variables.project)
  const network = textOf(resourceOf(resources, 'google_compute_network')?.values.name)
  const peeringCommand = (action: string, ...rest: string[]) => [
    ...['gcloud', 'compute', 'networks', 'peerings', action, ...rest, '--network', network, '--project', project],
  ]
  const peerings = runner.read(peeringCommand('list', '--format=value(name)')) ?? ''
  if (network && peerings.split('\n').includes(googlePeering)) {
    say.step(
      `Deleting the network's peering with Cloud SQL, which Google keeps in use for a while after the database is deleted (up to ${googlePeeringWait / 60_000} minutes)`,
    )
    const deletesPeering = async () => runner.succeeds(peeringCommand('delete', googlePeering, '--quiet'))
    if (!(await waitUntil(deletesPeering, googlePeeringWait, googleInterval, clock)))
      throw new Error(
        `Google still keeps the peering ${googlePeering} in use: run spyria remove --cloud gcp again later; it picks up from here`,
      )
  }
  const subnetworks = resources
    .filter((resource) => resource.type === 'google_compute_subnetwork')
    .map((resource) => `/subnetworks/${textOf(resource.values.name)}`)
  const serverlessAddressesLeft = async () =>
    (
      runner.read([
        ...['gcloud', 'compute', 'addresses', 'list', '--project', project],
        ...['--filter=name~^serverless-ipv4', '--format=value(subnetwork)'],
      ]) ?? ''
    )
      .split('\n')
      .some((subnetwork) => subnetworks.some((name) => subnetwork.endsWith(name)))
  if (await serverlessAddressesLeft()) {
    say.step(
      `Waiting for Google to release the addresses Cloud Run held in the network, one to two hours after the services were deleted (up to ${googleAddressWait / 3_600_000} hours). If this stops, run spyria remove --cloud gcp again: it picks up from here.`,
    )
    if (!(await waitUntil(async () => !(await serverlessAddressesLeft()), googleAddressWait, googleInterval, clock)))
      throw new Error(
        'Google has not released the Cloud Run addresses of the network yet: run spyria remove --cloud gcp again later; it picks up from here',
      )
  }
}

const removeFromGoogle = async (removal: Removal) => {
  const { resources, variables, keepsBackups, runner, tofu } = removal
  const database = resourceOf(resources, 'google_sql_database_instance')
  if (database) {
    say.step(
      keepsBackups
        ? 'Turning off the deletion protection of the database, keeping its backups and a final one once it is deleted'
        : 'Turning off the deletion protection of the database',
    )
    mustRun(
      runner,
      [
        ...[
          'gcloud',
          'sql',
          'instances',
          'patch',
          textOf(database.values.name),
          '--project',
          textOf(variables.project),
        ],
        '--no-deletion-protection',
        ...(keepsBackups
          ? ['--retain-backups-on-delete', '--final-backup']
          : ['--no-retain-backups-on-delete', '--no-final-backup']),
        '--quiet',
      ],
      'Preparing the database for deletion',
    )
  }
  const allButTheNetwork = resources.filter((resource) => !holdsGoogleNetwork(resource))
  if (allButTheNetwork.length > 0)
    destroy(
      tofu,
      'gcp',
      allButTheNetwork.map((resource) => resource.address),
    )
  if (allButTheNetwork.length === resources.length) return
  await releaseGoogleNetwork(removal)
  destroy(tofu, 'gcp')
}

const appOfId = (id: string) => {
  const [, group = '', app = ''] = /\/resourceGroups\/([^/]+)\/.*\/containerApps\/([^/]+)/i.exec(id) ?? []
  return { group, app }
}

const removeFromAzure = ({ resources, runner, tofu }: Removal) => {
  const domain = resourceOf(resources, 'azurerm_container_app_custom_domain')
  if (domain) {
    const hostname = textOf(domain.values.name)
    const { group, app } = appOfId(textOf(domain.values.container_app_id))
    const ofApp = ['--resource-group', group, '--name', app]
    const binding = runner.read([
      ...['az', 'containerapp', 'hostname', 'list', ...ofApp],
      ...['--query', `[?name=='${hostname}'].bindingType`, '-o', 'tsv'],
    ])
    if (binding && binding !== 'Disabled') {
      say.step(`Unbinding the certificate of ${hostname}, which Azure does not delete while it is bound`)
      mustRun(
        runner,
        ['az', 'containerapp', 'hostname', 'delete', ...ofApp, '--hostname', hostname, '--yes', '-o', 'none'],
        'Unbinding the certificate',
      )
    }
  }
  if (resources.length > 0) destroy(tofu, 'azure')
}

const backendOf = (folder: string) => {
  const file = join(folder, stateFileName)
  if (!existsSync(file)) return undefined
  const backends = (
    JSON.parse(readFileSync(file, 'utf8')) as { terraform?: { backend?: Record<string, StateBackend> } }
  ).terraform?.backend
  return Object.values(backends ?? {})[0]
}

type S3Version = { Key: string; VersionId: string }

const removeAwsState = (backend: StateBackend, runner: CommandRunner) => {
  const ofBucket = ['--bucket', backend.bucket ?? '', '--region', backend.region ?? '']
  const listed = JSON.parse(
    runner.read([
      ...['aws', 's3api', 'list-object-versions', ...ofBucket, '--prefix', backend.key ?? ''],
      ...['--output', 'json'],
    ]) ?? '{}',
  ) as { Versions?: S3Version[]; DeleteMarkers?: S3Version[] }
  const stateFiles = [backend.key, `${backend.key}.tflock`]
  const versions = [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])]
    .filter((version) => stateFiles.includes(version.Key))
    .map(({ Key, VersionId }) => ({ Key, VersionId }))
  for (let start = 0; start < versions.length; start += 1000)
    mustRun(
      runner,
      [
        ...['aws', 's3api', 'delete-objects', ...ofBucket],
        ...['--delete', JSON.stringify({ Objects: versions.slice(start, start + 1000), Quiet: true })],
        ...['--output', 'none'],
      ],
      'Deleting the state',
    )
  return runner.runInTerminal(['aws', 's3api', 'delete-bucket', ...ofBucket])
}

const removeGoogleState = (backend: StateBackend, runner: CommandRunner) => {
  runner.succeeds([
    'gcloud',
    'storage',
    'rm',
    '--recursive',
    '--all-versions',
    `gs://${backend.bucket}/${backend.prefix}`,
  ])
  return runner.runInTerminal(['gcloud', 'storage', 'buckets', 'delete', `gs://${backend.bucket}`, '--quiet'])
}

const removeAzureState = (backend: StateBackend, runner: CommandRunner) => {
  const ofContainer = [
    ...['--account-name', backend.storage_account_name ?? '', '--container-name', backend.container_name ?? ''],
    ...['--auth-mode', 'login'],
  ]
  runner.succeeds(['az', 'storage', 'blob', 'delete', ...ofContainer, '--name', backend.key ?? ''])
  if (runner.read(['az', 'storage', 'blob', 'list', ...ofContainer, '--query', 'length(@)', '-o', 'tsv']) !== '0')
    return false
  const ofGroup = [
    '--subscription',
    backend.subscription_id ?? '',
    '--resource-group',
    backend.resource_group_name ?? '',
  ]
  mustRun(
    runner,
    ['az', 'storage', 'account', 'delete', ...ofGroup, '--name', backend.storage_account_name ?? '', '--yes'],
    'Deleting the state storage account',
  )
  if (runner.read(['az', 'resource', 'list', ...ofGroup, '--query', 'length(@)', '-o', 'tsv']) === '0')
    mustRun(
      runner,
      [
        'az',
        'group',
        'delete',
        '--subscription',
        backend.subscription_id ?? '',
        '--name',
        backend.resource_group_name ?? '',
        '--yes',
      ],
      'Deleting the resource group of the state',
    )
  return true
}

const stateStoreNameOf = (backend: StateBackend) => backend.bucket ?? backend.storage_account_name ?? ''

const removeState = (folder: string, cloud: Cloud, runner: CommandRunner) => {
  if (hasOwnBackend(folder))
    return say.note('This folder names its own OpenTofu backend, so its state is left where it is.')
  const backend = backendOf(folder)
  if (backend) {
    say.step('Deleting the OpenTofu state of this deployment')
    const isStoreDeleted = { aws: removeAwsState, azure: removeAzureState, gcp: removeGoogleState }[cloud](
      backend,
      runner,
    )
    if (isStoreDeleted) say.note(`Deleted ${stateStoreNameOf(backend)}, which held no other state.`)
    else say.note(`Kept ${stateStoreNameOf(backend)}, which holds the state of another deployment.`)
  }
  rmSync(join(folder, stateFileName), { force: true })
  rmSync(join(folder, '.terraform'), { recursive: true, force: true })
}

const keptAfterRemoval = (cloud: Cloud, keepsBackups: boolean): string[] =>
  ({
    aws: [
      'the deployment secret, for its 7-day recovery window',
      ...(keepsBackups ? ['the final backup of the database, spyria-final, until you delete it in RDS'] : []),
    ],
    azure: [],
    gcp: [
      'the APIs setup turned on',
      ...(keepsBackups ? ['the backups of the database, until you delete them in Cloud SQL'] : []),
    ],
  })[cloud]

const confirmRemoval = (
  flags: Flags,
  hostname: string,
  resourceCount: number,
  keepsBackups: boolean,
  answerTo: (question: string) => string,
) => {
  say.step(
    `This deletes Spyria at ${hostname}: its ${resourceCount} resources, the database${keepsBackups ? '' : ' and its backups'} included. Nothing else in the account is touched.`,
  )
  if (flags.switches.has('yes')) return
  if (flags.switches.has('unattended'))
    throw new Error('Nothing was removed: pass --yes to remove without the question')
  if (answerTo(`Type ${hostname} to remove it`).trim().toLowerCase() !== hostname)
    throw new Error('Nothing was removed: the answer was not the hostname')
}

export const removeCloud = async (
  flags: Flags,
  cloud: Cloud,
  { runner = commandRunner, tofuIn = tofuOf, clock = realClock, answerTo = answerOf }: RemovalTools = {},
) => {
  const keepsBackups = flags.switches.has('keep-backups')
  if (keepsBackups && cloud === 'azure')
    throw new Error(
      'Azure deletes the backups of a deleted database: back the database up yourself first, then run this without --keep-backups',
    )
  say.title(`Remove Spyria from ${cloudNames[cloud]}`)
  const defaultFolder = markedCloudOf(process.cwd()) === cloud ? process.cwd() : join(homedir(), `spyria-${cloud}`)
  const folder = installFolderOf({
    ...flags,
    values: { ...flags.values, folder: flags.values.folder ?? defaultFolder },
  })
  if (markedCloudOf(folder) !== cloud)
    throw new Error(
      `${folder} holds no Spyria on ${cloudNames[cloud]}: pass --folder with the folder spyria setup --cloud ${cloud} made`,
    )
  const variablesFile = join(folder, 'terraform.tfvars')
  const variables = existsSync(variablesFile) ? tfVariablesFrom(readFileSync(variablesFile, 'utf8')) : {}
  assertOpenTofuIn(runner)
  signInTo(cloud, flags.switches.has('unattended'), runner)
  const tofu = tofuIn(folder)
  say.step('Initializing OpenTofu')
  if (!tofu.run(['init', '-input=false'])) throw new Error('tofu init failed: the message above says why')
  const resources = deployedResourcesOf(tofu)
  if (resources.length > 0) {
    confirmRemoval(flags, String(variables.hostname ?? ''), resources.length, keepsBackups, answerTo)
    say.step(
      `Removing takes ${removalTimes[cloud]}. If it stops, run spyria remove --cloud ${cloud} again: it picks up where it stopped.`,
    )
  }
  const removal: Removal = { resources, variables, keepsBackups, runner, tofu, clock }
  if (cloud === 'aws') removeFromAws(removal)
  else if (cloud === 'azure') removeFromAzure(removal)
  else await removeFromGoogle(removal)
  removeState(folder, cloud, runner)
  say.blank()
  say.success(`Spyria is removed from ${cloudNames[cloud]}.`)
  const kept = keptAfterRemoval(cloud, keepsBackups)
  if (kept.length > 0) say.note(['What stays:', ...kept.map((thing) => `- ${thing}`)].join('\n'))
  say.note(
    `${folder} keeps your answers in terraform.tfvars: delete it, or run spyria setup --cloud ${cloud} there again.`,
  )
}
