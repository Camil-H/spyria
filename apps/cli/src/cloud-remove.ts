import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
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
import { toolPathOf } from './tools.ts'

type StateResource = { address: string; mode: string; type: string; values: Record<string, unknown> }
type StateModule = { resources?: StateResource[]; child_modules?: StateModule[] }

export type Tofu = { run: (args: string[]) => boolean; read: (args: string[]) => string | undefined }

export type RemovalTools = {
  runner?: CommandRunner
  tofuIn?: (folder: string) => Promise<Tofu>
  clock?: Clock
  answerTo?: (question: string) => string
}

type Removal = {
  resources: StateResource[]
  finalBackup: string | undefined
  variables: Record<string, unknown>
  keepsBackups: boolean
  runner: CommandRunner
  tofu: Tofu
  clock: Clock
}

const googlePeeringWait = 60 * 60_000
const googleAddressWait = 3 * 60 * 60_000
const googleInterval = 60_000

const removalTimes: Record<Cloud, string> = {
  aws: 'about 20 minutes',
  azure: 'about 30 minutes',
  gcp: 'one to three hours, since Google releases the network addresses of a deleted service only after one to two hours',
}

const tofuOf = async (folder: string): Promise<Tofu> => {
  const tofu = await toolPathOf('tofu')
  return {
    run: (args) =>
      Bun.spawnSync([tofu, ...args], { cwd: folder, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
        .exitCode === 0,
    read: (args) => {
      const result = Bun.spawnSync([tofu, ...args], { cwd: folder, stdout: 'pipe', stderr: 'inherit' })
      return result.exitCode === 0 ? result.stdout.toString() : undefined
    },
  }
}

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

const mustRead = (runner: CommandRunner, command: string[], what: string) => {
  const output = runner.read(command)
  if (output === undefined) throw new Error(`${what} failed: the command above says why`)
  return output
}

const mustRun = (runner: CommandRunner, command: string[], what: string) => {
  if (!runner.runInTerminal(command)) throw new Error(`${what} failed: the command above says why`)
}

const destroy = (tofu: Tofu, cloud: Cloud, targets: string[] = []) => {
  if (!tofu.run(['destroy', '-input=false', '-auto-approve', ...targets.map((address) => `-target=${address}`)]))
    throw new Error(
      `tofu destroy failed: fix the cause shown above and run spyria remove --cloud ${cloud} again; it picks up where it stopped`,
    )
}

const isSnapshotIn = (region: string, snapshot: string, runner: CommandRunner) =>
  (
    JSON.parse(
      mustRead(
        runner,
        [
          ...['aws', 'rds', 'describe-db-snapshots', '--region', region],
          ...['--filters', `Name=db-snapshot-id,Values=${snapshot}`],
          ...['--query', 'DBSnapshots[].DBSnapshotIdentifier', '--output', 'json'],
        ],
        'Looking for the final backup of the database',
      ),
    ) as string[]
  ).includes(snapshot)

const finalBackupToDelete = (
  cloud: Cloud,
  resources: StateResource[],
  variables: Record<string, unknown>,
  keepsBackups: boolean,
  runner: CommandRunner,
) => {
  if (cloud !== 'aws' || keepsBackups) return undefined
  const snapshot = textOf(resourceOf(resources, 'aws_db_instance')?.values.final_snapshot_identifier) || 'spyria-final'
  return resources.length > 0 || isSnapshotIn(textOf(variables.region), snapshot, runner) ? snapshot : undefined
}

type CreatedHostCleanup<Machine> = {
  stopServer: () => void
  createdMachines: () => Machine[]
  deleteMachines: (machines: Machine[]) => void
}

const createdHostWait = 30 * 60_000
const createdHostInterval = 15_000

const removeCreatedHosts = async <Machine>(
  cloud: Cloud,
  cleanup: CreatedHostCleanup<Machine> | undefined,
  clock: Clock,
) => {
  if (!cleanup) return
  say.step('Stopping Spyria, so it creates no runtime host while it is removed')
  cleanup.stopServer()
  const machines = cleanup.createdMachines()
  if (machines.length === 0) return
  say.step('Deleting the runtime hosts Spyria created, and waiting until they are gone')
  cleanup.deleteMachines(machines)
  const areGone = async () => cleanup.createdMachines().length === 0
  if (!(await waitUntil(areGone, createdHostWait, createdHostInterval, clock)))
    throw new Error(
      `The runtime hosts Spyria created are not all gone yet: run spyria remove --cloud ${cloud} again later; it picks up from here`,
    )
}

const awsCreatedHostCleanupOf = ({ resources, variables, runner }: Removal): CreatedHostCleanup<string> | undefined => {
  const deployment = textOf(resourceOf(resources, 'aws_ecs_cluster')?.values.name)
  if (!deployment) return undefined
  const ofRegion = ['--region', textOf(variables.region)]
  const ofCluster = [...ofRegion, '--cluster', deployment]
  const runsServer = resources.some(
    (resource) => resource.type === 'aws_ecs_service' && resource.values.name === 'server',
  )
  return {
    stopServer: () => {
      if (!runsServer) return
      mustRun(
        runner,
        [
          ...['aws', 'ecs', 'update-service', ...ofCluster],
          ...['--service', 'server', '--desired-count', '0', '--output', 'none'],
        ],
        'Stopping Spyria',
      )
      mustRun(
        runner,
        ['aws', 'ecs', 'wait', 'services-stable', ...ofCluster, '--services', 'server'],
        'Stopping Spyria',
      )
    },
    createdMachines: () =>
      JSON.parse(
        mustRead(
          runner,
          [
            ...['aws', 'ec2', 'describe-instances', ...ofRegion, '--filters'],
            `Name=tag:spyria:created-host,Values=${deployment}`,
            'Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped',
            ...['--query', 'Reservations[].Instances[].InstanceId', '--output', 'json'],
          ],
          'Looking for the runtime hosts Spyria created',
        ),
      ) as string[],
    deleteMachines: (instances) =>
      mustRun(
        runner,
        ['aws', 'ec2', 'terminate-instances', ...ofRegion, '--instance-ids', ...instances, '--output', 'none'],
        'Deleting the runtime hosts Spyria created',
      ),
  }
}

const removeFromAws = async (removal: Removal) => {
  const { resources, finalBackup, variables, runner, tofu, clock } = removal
  await removeCreatedHosts('aws', awsCreatedHostCleanupOf(removal), clock)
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
  if (!finalBackup || !isSnapshotIn(region, finalBackup, runner)) return
  const ofSnapshot = ['--region', region, '--db-snapshot-identifier', finalBackup]
  say.step(`Deleting the final backup of the database, ${finalBackup}, once RDS has finished it`)
  mustRun(runner, ['aws', 'rds', 'wait', 'db-snapshot-available', ...ofSnapshot], 'Waiting for the final backup')
  mustRun(runner, ['aws', 'rds', 'delete-db-snapshot', ...ofSnapshot, '--output', 'none'], 'Deleting the final backup')
}

const outlivesGoogleServices = (resource: StateResource) =>
  [
    'google_compute_network',
    'google_compute_subnetwork',
    'google_service_networking_connection',
    'google_project_service',
  ].includes(resource.type) ||
  (resource.type === 'google_compute_global_address' && resource.values.purpose === 'VPC_PEERING')

const googlePeering = 'servicenetworking-googleapis-com'

const releaseGoogleNetwork = async ({ resources, variables, runner, clock }: Removal) => {
  const project = textOf(variables.project)
  const network = textOf(resourceOf(resources, 'google_compute_network')?.values.name)
  const peeringCommand = (action: string, ...rest: string[]) => [
    ...['gcloud', 'compute', 'networks', 'peerings', action, ...rest, '--network', network, '--project', project],
  ]
  const peerings = runner.read(peeringCommand('list', '--flatten=peerings', '--format=value(peerings.name)')) ?? ''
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

type GoogleMachine = { name: string; zone: string }

const googleCreatedHostCleanupOf = ({
  resources,
  variables,
  runner,
}: Removal): CreatedHostCleanup<GoogleMachine> | undefined => {
  const server = resources.find(
    (resource) => resource.type === 'google_cloud_run_v2_service' && textOf(resource.values.name).endsWith('-server'),
  )
  if (!server) return undefined
  const serverName = textOf(server.values.name)
  const deployment = serverName.slice(0, -'-server'.length)
  const ofProject = ['--project', textOf(variables.project)]
  const ofServer = [serverName, '--region', textOf(server.values.location) || textOf(variables.region), ...ofProject]
  return {
    stopServer: () => {
      if (runner.succeeds(['gcloud', 'run', 'services', 'describe', ...ofServer, '--format=value(name)']))
        mustRun(runner, ['gcloud', 'run', 'services', 'delete', ...ofServer, '--quiet'], 'Stopping Spyria')
    },
    createdMachines: () =>
      (
        JSON.parse(
          mustRead(
            runner,
            [
              ...['gcloud', 'compute', 'instances', 'list', ...ofProject],
              `--filter=labels.spyria-created-host=${deployment}`,
              '--format=json(name,zone)',
            ],
            'Looking for the runtime hosts Spyria created',
          ),
        ) as GoogleMachine[]
      ).map(({ name, zone }) => ({ name, zone: zone.split('/').at(-1) ?? '' })),
    deleteMachines: (machines) => {
      for (const zone of new Set(machines.map((machine) => machine.zone)))
        mustRun(
          runner,
          [
            ...['gcloud', 'compute', 'instances', 'delete'],
            ...machines.filter((machine) => machine.zone === zone).map((machine) => machine.name),
            ...['--zone', zone, ...ofProject, '--delete-disks=all', '--quiet'],
          ],
          'Deleting the runtime hosts Spyria created',
        )
    },
  }
}

const removeFromGoogle = async (removal: Removal) => {
  const { resources, variables, keepsBackups, runner, tofu, clock } = removal
  await removeCreatedHosts('gcp', googleCreatedHostCleanupOf(removal), clock)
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
  const allButTheNetwork = resources.filter((resource) => !outlivesGoogleServices(resource))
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
  const [, subscription = '', group = '', app = ''] =
    /\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/.*\/containerApps\/([^/]+)/i.exec(id) ?? []
  return { subscription, group, app }
}

type AzureResource = { id: string; type: string }

const createdHostsGroupSuffix = '-created-hosts'
const azureDeletionOrder = ['microsoft.compute/virtualmachines', 'microsoft.network/networkinterfaces']
const azureDeletionStepOf = ({ type }: AzureResource) => {
  const step = azureDeletionOrder.indexOf(type.toLowerCase())
  return step === -1 ? azureDeletionOrder.length : step
}

const azureCreatedHostCleanupOf = ({ resources, runner }: Removal): CreatedHostCleanup<AzureResource> | undefined => {
  const group = resources.find(
    (resource) =>
      resource.type === 'azurerm_resource_group' && textOf(resource.values.name).endsWith(createdHostsGroupSuffix),
  )
  if (!group) return undefined
  const groupName = textOf(group.values.name)
  const deployment = groupName.slice(0, -createdHostsGroupSuffix.length)
  const subscription = /\/subscriptions\/([^/]+)/i.exec(textOf(group.values.id))?.[1] ?? ''
  const ofGroup = ['--subscription', subscription, '--resource-group', groupName]
  const server = resources.find(
    (resource) => resource.type === 'azurerm_container_app' && textOf(resource.values.name) === `${deployment}-server`,
  )
  return {
    stopServer: () => {
      if (!server) return
      const app = appOfId(textOf(server.values.id))
      const ofApp = ['--subscription', app.subscription, '--resource-group', app.group, '--name', app.app]
      if (runner.succeeds(['az', 'containerapp', 'show', ...ofApp, '--query', 'id', '-o', 'tsv']))
        mustRun(runner, ['az', 'containerapp', 'delete', ...ofApp, '--yes', '-o', 'none'], 'Stopping Spyria')
    },
    createdMachines: () =>
      JSON.parse(
        mustRead(
          runner,
          ['az', 'resource', 'list', ...ofGroup, '--query', '[].{id: id, type: type}', '-o', 'json'],
          'Looking for the runtime hosts Spyria created',
        ),
      ) as AzureResource[],
    deleteMachines: (machines) => {
      for (let step = 0; step <= azureDeletionOrder.length; step++) {
        const ids = machines.filter((machine) => azureDeletionStepOf(machine) === step).map((machine) => machine.id)
        if (ids.length > 0)
          mustRun(
            runner,
            ['az', 'resource', 'delete', '--ids', ...ids, '-o', 'none'],
            'Deleting the runtime hosts Spyria created',
          )
      }
    },
  }
}

const removeFromAzure = async (removal: Removal) => {
  const { resources, runner, tofu, clock } = removal
  const domain = resourceOf(resources, 'azurerm_container_app_custom_domain')
  if (domain) {
    const hostname = textOf(domain.values.name)
    const { subscription, group, app } = appOfId(textOf(domain.values.container_app_id))
    const ofApp = ['--subscription', subscription, '--resource-group', group, '--name', app]
    const bindings = JSON.parse(
      mustRead(
        runner,
        [
          ...['az', 'containerapp', 'hostname', 'list', ...ofApp],
          ...['--query', `[?name=='${hostname}'].bindingType`, '-o', 'json'],
        ],
        `Reading the binding of ${hostname}`,
      ),
    ) as string[]
    if (bindings.some((binding) => binding !== 'Disabled')) {
      say.step(`Unbinding the certificate of ${hostname}, which Azure does not delete while it is bound`)
      mustRun(
        runner,
        ['az', 'containerapp', 'hostname', 'delete', ...ofApp, '--hostname', hostname, '--yes', '-o', 'none'],
        'Unbinding the certificate',
      )
    }
  }
  await removeCreatedHosts('azure', azureCreatedHostCleanupOf(removal), clock)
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
    mustRead(
      runner,
      [
        ...['aws', 's3api', 'list-object-versions', ...ofBucket],
        ...[
          '--query',
          '{Versions: Versions[].{Key: Key, VersionId: VersionId}, DeleteMarkers: DeleteMarkers[].{Key: Key, VersionId: VersionId}}',
        ],
        ...['--output', 'json'],
      ],
      `Reading the state bucket ${backend.bucket}`,
    ),
  ) as { Versions?: S3Version[] | null; DeleteMarkers?: S3Version[] | null }
  const stateFiles = [backend.key, `${backend.key}.tflock`]
  const versions = [...(listed.Versions ?? []), ...(listed.DeleteMarkers ?? [])]
  const ours = versions.filter((version) => stateFiles.includes(version.Key))
  for (let start = 0; start < ours.length; start += 1000)
    mustRun(
      runner,
      [
        ...['aws', 's3api', 'delete-objects', ...ofBucket],
        ...['--delete', JSON.stringify({ Objects: ours.slice(start, start + 1000), Quiet: true })],
        ...['--output', 'none'],
      ],
      'Deleting the state',
    )
  if (versions.length > ours.length) return false
  mustRun(runner, ['aws', 's3api', 'delete-bucket', ...ofBucket], `Deleting the state bucket ${backend.bucket}`)
  return true
}

const removeGoogleState = (backend: StateBackend, runner: CommandRunner) => {
  const bucket = `gs://${backend.bucket}`
  const ourFolder = `${bucket}/${backend.prefix}/`
  const objects = (runner.read(['gcloud', 'storage', 'ls', '--all-versions', '--recursive', bucket]) ?? '')
    .split('\n')
    .filter((line) => line.startsWith(`${bucket}/`) && !line.endsWith('/:') && !line.endsWith('/'))
  if (objects.some((object) => object.startsWith(ourFolder)))
    mustRun(runner, ['gcloud', 'storage', 'rm', '--recursive', '--all-versions', ourFolder], 'Deleting the state')
  if (objects.some((object) => !object.startsWith(ourFolder))) return false
  mustRun(runner, ['gcloud', 'storage', 'buckets', 'delete', bucket, '--quiet'], `Deleting the state bucket ${bucket}`)
  return true
}

const removeAzureState = (backend: StateBackend, runner: CommandRunner) => {
  const ofContainer = [
    ...['--account-name', backend.storage_account_name ?? '', '--container-name', backend.container_name ?? ''],
    ...['--auth-mode', 'login'],
  ]
  const blobs = JSON.parse(
    mustRead(
      runner,
      ['az', 'storage', 'blob', 'list', ...ofContainer, '--query', '[].name', '-o', 'json'],
      `Reading the state storage account ${backend.storage_account_name}`,
    ),
  ) as string[]
  if (blobs.includes(backend.key ?? ''))
    mustRun(
      runner,
      ['az', 'storage', 'blob', 'delete', ...ofContainer, '--name', backend.key ?? '', '-o', 'none'],
      'Deleting the state',
    )
  if (blobs.some((blob) => blob !== backend.key)) return false
  const subscription = ['--subscription', backend.subscription_id ?? '']
  const ofGroup = [...subscription, '--resource-group', backend.resource_group_name ?? '']
  mustRun(
    runner,
    ['az', 'storage', 'account', 'delete', ...ofGroup, '--name', backend.storage_account_name ?? '', '--yes'],
    'Deleting the state storage account',
  )
  const leftInGroup = mustRead(
    runner,
    ['az', 'resource', 'list', ...ofGroup, '--query', '[].id', '-o', 'json'],
    `Reading the resource group ${backend.resource_group_name}`,
  )
  if ((JSON.parse(leftInGroup) as string[]).length === 0)
    mustRun(
      runner,
      ['az', 'group', 'delete', ...subscription, '--name', backend.resource_group_name ?? '', '--yes'],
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
  whatIsDeleted: string,
  answerTo: (question: string) => string,
) => {
  say.step(`This deletes ${whatIsDeleted}. Nothing else in the account is touched.`)
  if (flags.switches.has('yes')) return
  if (flags.switches.has('unattended'))
    throw new Error('Nothing was removed: pass --yes to remove without the question')
  if (answerTo(`Type ${hostname} to remove it`).trim().toLowerCase() !== hostname)
    throw new Error('Nothing was removed: the answer was not the hostname')
}

const whatIsDeletedOf = (hostname: string, resourceCount: number, keepsBackups: boolean, finalBackup?: string) =>
  resourceCount > 0
    ? `Spyria at ${hostname}: its ${resourceCount} resources, the database${keepsBackups ? '' : ' and its backups'} included`
    : `the final backup of the database of Spyria at ${hostname}, ${finalBackup}`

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
  const tofu = await tofuIn(folder)
  signInTo(cloud, flags.switches.has('unattended'), runner)
  say.step('Initializing OpenTofu')
  if (!tofu.run(['init', '-input=false'])) throw new Error('tofu init failed: the message above says why')
  const resources = deployedResourcesOf(tofu)
  const finalBackup = finalBackupToDelete(cloud, resources, variables, keepsBackups, runner)
  const hostname = String(variables.hostname ?? '')
  if (resources.length > 0 || finalBackup)
    confirmRemoval(flags, hostname, whatIsDeletedOf(hostname, resources.length, keepsBackups, finalBackup), answerTo)
  if (resources.length > 0) {
    say.step(
      `Removing takes ${removalTimes[cloud]}. If it stops, run spyria remove --cloud ${cloud} again: it picks up where it stopped.`,
    )
  }
  const removal: Removal = { resources, finalBackup, variables, keepsBackups, runner, tofu, clock }
  if (cloud === 'aws') await removeFromAws(removal)
  else if (cloud === 'azure') await removeFromAzure(removal)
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
