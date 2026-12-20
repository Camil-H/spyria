import './testing/plain-output.ts'
import { afterAll, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Cloud, CommandRunner } from './cloud.ts'
import type { Clock } from './cloud-https.ts'
import { removeCloud, type Tofu } from './cloud-remove.ts'
import { parseFlags } from './flags.ts'

const rejectionOf = (promise: Promise<unknown>) => promise.catch((error: unknown) => error)

const root = mkdtempSync(join(tmpdir(), 'spyria-remove-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

type Resource = {
  address: string
  mode: string
  type: string
  values: Record<string, unknown>
  depends_on?: string[]
}
type CloudAnswers = { read?: (line: string) => string | undefined; succeeds?: (line: string) => boolean }

const signInChecks = [
  'aws sts get-caller-identity',
  'az account show',
  'gcloud auth application-default print-access-token',
]

const fakeClock = (): Clock & { elapsed: () => number } => {
  let now = 0
  return {
    now: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds
    },
    elapsed: () => now,
  }
}

const withDependents = (state: Resource[], targets: string[]): Set<string> => {
  const destroyed = new Set(targets)
  let grew = true
  while (grew) {
    grew = false
    for (const resource of state)
      if (!destroyed.has(resource.address) && resource.depends_on?.some((address) => destroyed.has(address))) {
        destroyed.add(resource.address)
        grew = true
      }
  }
  return destroyed
}

const deploymentOf = (cloud: Cloud, resources: Resource[], backend?: Record<string, Record<string, unknown>>) => {
  const folder = mkdtempSync(join(root, `${cloud}-`))
  writeFileSync(join(folder, '.spyria-cloud'), `${cloud}\n`)
  writeFileSync(
    join(folder, 'terraform.tfvars'),
    'hostname = "spyria.example.com"\nregion = "eu-west-1"\nproject = "acme"\n',
  )
  if (backend) writeFileSync(join(folder, 'state.tf.json'), JSON.stringify({ terraform: { backend } }))
  mkdirSync(join(folder, '.terraform'))
  let state = [...resources]
  const tofuRuns: string[] = []
  const tofu: Tofu = {
    run: (args) => {
      tofuRuns.push(args.join(' '))
      if (args[0] !== 'destroy') return true
      const targets = args.filter((arg) => arg.startsWith('-target=')).map((arg) => arg.slice('-target='.length))
      const destroyed = withDependents(state, targets)
      state = targets.length > 0 ? state.filter((resource) => !destroyed.has(resource.address)) : []
      return true
    },
    read: () =>
      JSON.stringify({ format_version: '1.0', values: { root_module: { child_modules: [{ resources: state }] } } }),
  }
  return { folder, tofu, tofuRuns, state: () => state }
}

const cloudOf = ({ read = () => undefined, succeeds = () => true }: CloudAnswers = {}) => {
  const ran: string[] = []
  const runner: CommandRunner = {
    isInstalled: () => true,
    succeeds: (command) => {
      const line = command.join(' ')
      if (signInChecks.includes(line)) return true
      ran.push(line)
      return succeeds(line)
    },
    runInTerminal: (command) => {
      const line = command.join(' ')
      ran.push(line)
      return succeeds(line)
    },
    read: (command) => {
      const line = command.join(' ')
      ran.push(line)
      return read(line)
    },
  }
  return { runner, ran }
}

const resource = (
  address: string,
  type: string,
  values: Record<string, unknown> = {},
  dependsOn: string[] = [],
): Resource => ({
  address: `module.control_plane.${address}`,
  mode: 'managed',
  type,
  values,
  depends_on: dependsOn.map((dependency) => `module.control_plane.${dependency}`),
})

const flagsOf = (folder: string, ...more: string[]) => parseFlags(['remove', '--folder', folder, ...more])
const printedBy = async (removing: () => Promise<unknown>) => {
  const printed = spyOn(console, 'log')
  try {
    await removing()
    return printed.mock.calls.flat().join('\n')
  } finally {
    printed.mockRestore()
  }
}

const awsResources = [
  resource('aws_db_instance.postgres', 'aws_db_instance', {
    identifier: 'spyria',
    deletion_protection: true,
    final_snapshot_identifier: 'spyria-final',
  }),
  resource('aws_ecs_service.server', 'aws_ecs_service'),
]
const awsBackend = {
  s3: { bucket: 'spyria-state-123-eu-west-1', key: 'spyria.example.com/terraform.tfstate', region: 'eu-west-1' },
}
const ofBucket = '--bucket spyria-state-123-eu-west-1 --region eu-west-1'
const ofSnapshot = '--region eu-west-1 --db-snapshot-identifier spyria-final'
const snapshotLookup =
  'aws rds describe-db-snapshots --region eu-west-1 --filters Name=db-snapshot-id,Values=spyria-final --query DBSnapshots[].DBSnapshotIdentifier --output json'
const versionsLookup = `aws s3api list-object-versions ${ofBucket} --query {Versions: Versions[].{Key: Key, VersionId: VersionId}, DeleteMarkers: DeleteMarkers[].{Key: Key, VersionId: VersionId}} --output json`
const awsAnswers =
  (versions: unknown, snapshots = '["spyria-final"]') =>
  (line: string) => {
    if (line === snapshotLookup) return snapshots
    if (line === versionsLookup) return versions === undefined ? undefined : JSON.stringify(versions)
    return undefined
  }

test('on AWS, remove turns off the database protection, destroys, deletes the final backup, then the state and its bucket once empty', async () => {
  const deployment = deploymentOf('aws', awsResources, awsBackend)
  const cloud = cloudOf({
    read: awsAnswers({
      Versions: [
        { Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v1' },
        { Key: 'spyria.example.com/terraform.tfstate.tflock', VersionId: 'v2' },
      ],
      DeleteMarkers: [{ Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v4' }],
    }),
  })
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'aws', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
    clock: fakeClock(),
  })
  expect(deployment.tofuRuns).toEqual(['init -input=false', 'destroy -input=false -auto-approve'])
  expect(deployment.state()).toEqual([])
  expect(cloud.ran).toEqual([
    'aws rds modify-db-instance --region eu-west-1 --db-instance-identifier spyria --no-deletion-protection --apply-immediately --output none',
    snapshotLookup,
    `aws rds wait db-snapshot-available ${ofSnapshot}`,
    `aws rds delete-db-snapshot ${ofSnapshot} --output none`,
    versionsLookup,
    `aws s3api delete-objects ${ofBucket} --delete ${JSON.stringify({
      Objects: [
        { Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v1' },
        { Key: 'spyria.example.com/terraform.tfstate.tflock', VersionId: 'v2' },
        { Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v4' },
      ],
      Quiet: true,
    })} --output none`,
    `aws s3api delete-bucket ${ofBucket}`,
  ])
  expect(existsSync(join(deployment.folder, 'state.tf.json'))).toBe(false)
  expect(existsSync(join(deployment.folder, '.terraform'))).toBe(false)
  expect(existsSync(join(deployment.folder, 'terraform.tfvars'))).toBe(true)
})

test('with --keep-backups on AWS, the final backup stays; a state bucket holding another deployment stays too', async () => {
  const deployment = deploymentOf('aws', awsResources, awsBackend)
  const cloud = cloudOf({
    read: awsAnswers({
      Versions: [
        { Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v1' },
        { Key: 'other.example.com/terraform.tfstate', VersionId: 'v9' },
      ],
      DeleteMarkers: null,
    }),
  })
  const output = await printedBy(() =>
    removeCloud(flagsOf(deployment.folder, '--yes', '--keep-backups'), 'aws', {
      runner: cloud.runner,
      tofuIn: async () => deployment.tofu,
      clock: fakeClock(),
    }),
  )
  expect(cloud.ran.filter((line) => line.includes('snapshot'))).toEqual([])
  expect(cloud.ran.filter((line) => line.startsWith('aws s3api delete-bucket'))).toEqual([])
  expect(cloud.ran).toContain(
    `aws s3api delete-objects ${ofBucket} --delete ${JSON.stringify({
      Objects: [{ Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v1' }],
      Quiet: true,
    })} --output none`,
  )
  expect(output).toContain('Kept spyria-state-123-eu-west-1, which holds the state of another deployment.')
  expect(output).toContain('the final backup of the database, spyria-final, until you delete it in RDS')
})

test('a final backup kept by an earlier removal is deleted by a later one only once the hostname is typed back', async () => {
  const deployment = deploymentOf('aws', [])
  const cloud = cloudOf({ read: awsAnswers({ Versions: null, DeleteMarkers: null }) })
  const tools = { runner: cloud.runner, tofuIn: async () => deployment.tofu, clock: fakeClock() }
  const unattended = await rejectionOf(removeCloud(flagsOf(deployment.folder, '--unattended'), 'aws', tools))
  expect(String(unattended)).toContain('Nothing was removed: pass --yes')
  expect(cloud.ran).toEqual([snapshotLookup])
  const questions: string[] = []
  const output = await printedBy(() =>
    removeCloud(flagsOf(deployment.folder), 'aws', {
      ...tools,
      answerTo: (question) => {
        questions.push(question)
        return 'spyria.example.com'
      },
    }),
  )
  expect(output).toContain(
    'This deletes the final backup of the database of Spyria at spyria.example.com, spyria-final.',
  )
  expect(questions).toEqual(['Type spyria.example.com to remove it'])
  expect(cloud.ran.slice(-2)).toEqual([
    `aws rds wait db-snapshot-available ${ofSnapshot}`,
    `aws rds delete-db-snapshot ${ofSnapshot} --output none`,
  ])
  expect(deployment.tofuRuns).not.toContain('destroy -input=false -auto-approve')
})

test('a state bucket that cannot be read stops remove and keeps the backend file, so a run again finds the state', async () => {
  const deployment = deploymentOf('aws', awsResources, awsBackend)
  const cloud = cloudOf({ read: awsAnswers(undefined) })
  const failure = await rejectionOf(
    removeCloud(flagsOf(deployment.folder, '--yes'), 'aws', {
      runner: cloud.runner,
      tofuIn: async () => deployment.tofu,
      clock: fakeClock(),
    }),
  )
  expect(String(failure)).toContain('Reading the state bucket spyria-state-123-eu-west-1 failed')
  expect(cloud.ran.filter((line) => line.startsWith('aws s3api delete'))).toEqual([])
  expect(existsSync(join(deployment.folder, 'state.tf.json'))).toBe(true)
  expect(existsSync(join(deployment.folder, '.terraform'))).toBe(true)
})

const googleResources = [
  resource('google_project_service.api["sqladmin.googleapis.com"]', 'google_project_service'),
  resource(
    'google_sql_database_instance.postgres',
    'google_sql_database_instance',
    { name: 'spyria', settings: [{ deletion_protection_enabled: true }] },
    ['google_project_service.api["sqladmin.googleapis.com"]', 'google_service_networking_connection.database'],
  ),
  resource('google_cloud_run_v2_service.server', 'google_cloud_run_v2_service', {}, [
    'google_compute_subnetwork.main',
    'google_sql_database_instance.postgres',
  ]),
  resource('google_compute_global_address.public', 'google_compute_global_address', { purpose: '' }, [
    'google_project_service.api["sqladmin.googleapis.com"]',
  ]),
  resource(
    'google_compute_global_address.database_peering',
    'google_compute_global_address',
    { purpose: 'VPC_PEERING' },
    ['google_compute_network.main'],
  ),
  resource('google_service_networking_connection.database', 'google_service_networking_connection', {}, [
    'google_compute_global_address.database_peering',
  ]),
  resource('google_compute_subnetwork.main', 'google_compute_subnetwork', { name: 'spyria' }, [
    'google_compute_network.main',
  ]),
  resource('google_compute_network.main', 'google_compute_network', { name: 'spyria' }, [
    'google_project_service.api["sqladmin.googleapis.com"]',
  ]),
]
const googleBackend = { gcs: { bucket: 'acme-spyria-state', prefix: 'spyria.example.com' } }
const peeringLookup =
  'gcloud compute networks peerings list --flatten=peerings --format=value(peerings.name) --network spyria --project acme'
const addressLookup =
  'gcloud compute addresses list --project acme --filter=name~^serverless-ipv4 --format=value(subnetwork)'
const serverlessAddress = 'https://www.googleapis.com/compute/v1/projects/acme/regions/europe-west1/subnetworks/spyria'
const bucketListing = 'gcloud storage ls --all-versions --recursive gs://acme-spyria-state'
const ourStateListing = [
  'gs://acme-spyria-state/spyria.example.com/:',
  'gs://acme-spyria-state/spyria.example.com/default.tfstate#1700000000000001',
  'gs://acme-spyria-state/spyria.example.com/default.tfstate#1700000000000002',
  '',
].join('\n')

test('on Google Cloud, remove destroys all but the network and the APIs it depends on, deletes the peering once Google lets it, waits for the Cloud Run addresses, then destroys the rest', async () => {
  const deployment = deploymentOf('gcp', googleResources, googleBackend)
  let peeringRefusals = 2
  let addressChecks = 0
  const cloud = cloudOf({
    read: (line) => {
      if (line === peeringLookup) return 'servicenetworking-googleapis-com'
      if (line === addressLookup) return ++addressChecks <= 90 ? serverlessAddress : undefined
      if (line === bucketListing) return ourStateListing
      return undefined
    },
    succeeds: (line) => !line.startsWith('gcloud compute networks peerings delete') || peeringRefusals-- <= 0,
  })
  const clock = fakeClock()
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'gcp', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
    clock,
  })
  expect(deployment.tofuRuns).toEqual([
    'init -input=false',
    [
      'destroy -input=false -auto-approve',
      '-target=module.control_plane.google_sql_database_instance.postgres',
      '-target=module.control_plane.google_cloud_run_v2_service.server',
      '-target=module.control_plane.google_compute_global_address.public',
    ].join(' '),
    'destroy -input=false -auto-approve',
  ])
  expect(cloud.ran[0]).toBe(
    'gcloud sql instances patch spyria --project acme --no-deletion-protection --no-retain-backups-on-delete --no-final-backup --quiet',
  )
  expect(cloud.ran.filter((line) => line.startsWith('gcloud compute networks peerings delete'))).toHaveLength(3)
  expect(cloud.ran.slice(-3)).toEqual([
    bucketListing,
    'gcloud storage rm --recursive --all-versions gs://acme-spyria-state/spyria.example.com/',
    'gcloud storage buckets delete gs://acme-spyria-state --quiet',
  ])
  expect(clock.elapsed()).toBe((2 + 89) * 60_000)
})

test('on Google Cloud, addresses Google still holds after the wait stop remove with the step to run it again, which picks up from the network', async () => {
  const deployment = deploymentOf('gcp', googleResources, googleBackend)
  let released = false
  const cloud = cloudOf({
    read: (line) => {
      if (line === addressLookup && !released) return serverlessAddress
      if (line === bucketListing)
        return `${ourStateListing}gs://acme-spyria-state/other.example.com/default.tfstate#1700000000000003\n`
      return undefined
    },
  })
  const failure = await rejectionOf(
    removeCloud(flagsOf(deployment.folder, '--yes', '--keep-backups'), 'gcp', {
      runner: cloud.runner,
      tofuIn: async () => deployment.tofu,
      clock: fakeClock(),
    }),
  )
  expect(String(failure)).toContain('run spyria remove --cloud gcp again later; it picks up from here')
  expect(cloud.ran[0]).toContain('--no-deletion-protection --retain-backups-on-delete --final-backup')
  expect(deployment.state().map((left) => left.type)).toEqual([
    'google_project_service',
    'google_compute_global_address',
    'google_service_networking_connection',
    'google_compute_subnetwork',
    'google_compute_network',
  ])
  expect(existsSync(join(deployment.folder, 'state.tf.json'))).toBe(true)
  released = true
  const questions: string[] = []
  const output = await printedBy(() =>
    removeCloud(flagsOf(deployment.folder), 'gcp', {
      runner: cloud.runner,
      tofuIn: async () => deployment.tofu,
      clock: fakeClock(),
      answerTo: (question) => {
        questions.push(question)
        return 'spyria.example.com'
      },
    }),
  )
  expect(questions).toEqual(['Type spyria.example.com to remove it'])
  expect(deployment.tofuRuns.slice(-1)).toEqual(['destroy -input=false -auto-approve'])
  expect(deployment.state()).toEqual([])
  expect(cloud.ran).not.toContain('gcloud storage buckets delete gs://acme-spyria-state --quiet')
  expect(output).toContain('Kept acme-spyria-state, which holds the state of another deployment.')
})

const containerAppId = '/subscriptions/sub-1/resourceGroups/spyria/providers/Microsoft.App/containerApps/spyria-server'
const azureResources = [
  resource('azurerm_container_app_custom_domain.hostname[0]', 'azurerm_container_app_custom_domain', {
    name: 'spyria.example.com',
    container_app_id: containerAppId,
  }),
  resource(
    'azurerm_container_app_environment_managed_certificate.hostname[0]',
    'azurerm_container_app_environment_managed_certificate',
  ),
  resource('azurerm_resource_group.main', 'azurerm_resource_group'),
]
const azureBackend = {
  azurerm: {
    resource_group_name: 'spyria-state',
    storage_account_name: 'spyriastate0123',
    container_name: 'tofu-state',
    key: 'spyria.example.com.tfstate',
    subscription_id: 'sub-1',
  },
}
const ofApp = '--subscription sub-1 --resource-group spyria --name spyria-server'
const bindingLookup = `az containerapp hostname list ${ofApp} --query [?name=='spyria.example.com'].bindingType -o json`
const ofContainer = '--account-name spyriastate0123 --container-name tofu-state --auth-mode login'
const ofGroup = '--subscription sub-1 --resource-group spyria-state'

test("on Azure, remove unbinds the certificate in the deployment's subscription before destroying, then deletes the state account and its group once they hold nothing else", async () => {
  const deployment = deploymentOf('azure', azureResources, azureBackend)
  const cloud = cloudOf({
    read: (line) => {
      if (line === bindingLookup) return '["SniEnabled"]'
      if (line.startsWith('az storage blob list')) return '["spyria.example.com.tfstate"]'
      if (line.startsWith('az resource list')) return '[]'
      return undefined
    },
  })
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'azure', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
    clock: fakeClock(),
  })
  expect(cloud.ran).toEqual([
    bindingLookup,
    `az containerapp hostname delete ${ofApp} --hostname spyria.example.com --yes -o none`,
    `az storage blob list ${ofContainer} --query [].name -o json`,
    `az storage blob delete ${ofContainer} --name spyria.example.com.tfstate -o none`,
    `az storage account delete ${ofGroup} --name spyriastate0123 --yes`,
    `az resource list ${ofGroup} --query [].id -o json`,
    'az group delete --subscription sub-1 --name spyria-state --yes',
  ])
  expect(deployment.tofuRuns).toEqual(['init -input=false', 'destroy -input=false -auto-approve'])
})

test('on Azure, a binding that cannot be read stops remove before destroying, instead of failing on the bound certificate', async () => {
  const deployment = deploymentOf('azure', azureResources, azureBackend)
  const cloud = cloudOf()
  const failure = await rejectionOf(
    removeCloud(flagsOf(deployment.folder, '--yes'), 'azure', {
      runner: cloud.runner,
      tofuIn: async () => deployment.tofu,
      clock: fakeClock(),
    }),
  )
  expect(String(failure)).toContain('Reading the binding of spyria.example.com failed')
  expect(deployment.tofuRuns).toEqual(['init -input=false'])
})

test('Azure refuses --keep-backups before touching anything, since it deletes the backups of a deleted database', async () => {
  const deployment = deploymentOf('azure', azureResources, azureBackend)
  const cloud = cloudOf()
  const failure = await rejectionOf(
    removeCloud(flagsOf(deployment.folder, '--keep-backups'), 'azure', {
      runner: cloud.runner,
      tofuIn: async () => deployment.tofu,
    }),
  )
  expect(String(failure)).toContain('Azure deletes the backups of a deleted database')
  expect(deployment.tofuRuns).toEqual([])
  expect(cloud.ran).toEqual([])
})

test('nothing is removed without the hostname typed back, or without --yes when unattended', async () => {
  const deployment = deploymentOf('aws', awsResources, awsBackend)
  const cloud = cloudOf()
  const tools = { runner: cloud.runner, tofuIn: async () => deployment.tofu }
  const wrongAnswer = await rejectionOf(
    removeCloud(flagsOf(deployment.folder), 'aws', { ...tools, answerTo: () => 'spyria' }),
  )
  const unattended = await rejectionOf(removeCloud(flagsOf(deployment.folder, '--unattended'), 'aws', tools))
  expect(String(wrongAnswer)).toContain('Nothing was removed: the answer was not the hostname')
  expect(String(unattended)).toContain('Nothing was removed: pass --yes')
  expect(deployment.tofuRuns).toEqual(['init -input=false', 'init -input=false'])
  expect(cloud.ran).toEqual([])
})

test('remove refuses a folder setup did not make for that cloud', async () => {
  const deployment = deploymentOf('gcp', googleResources, googleBackend)
  const cloud = cloudOf()
  const failure = await rejectionOf(
    removeCloud(flagsOf(deployment.folder, '--yes'), 'aws', {
      runner: cloud.runner,
      tofuIn: async () => deployment.tofu,
    }),
  )
  expect(String(failure)).toContain('holds no Spyria on AWS: pass --folder')
  expect(deployment.tofuRuns).toEqual([])
})

test('run again once everything is gone, remove asks nothing and destroys nothing; a backend of your own is left alone', async () => {
  const deployment = deploymentOf('azure', [])
  writeFileSync(join(deployment.folder, 'backend.tf'), 'terraform {\n  backend "azurerm" {}\n}\n')
  const cloud = cloudOf()
  await removeCloud(flagsOf(deployment.folder, '--unattended'), 'azure', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
  })
  expect(deployment.tofuRuns).toEqual(['init -input=false'])
  expect(cloud.ran).toEqual([])
  expect(existsSync(join(deployment.folder, 'backend.tf'))).toBe(true)
})

const awsServing = [
  ...awsResources,
  resource('aws_ecs_cluster.main', 'aws_ecs_cluster', { name: 'spyria' }),
  resource('aws_ecs_service.service["server"]', 'aws_ecs_service', { name: 'server' }),
]
const ofCluster = '--region eu-west-1 --cluster spyria'
const awsServerStop = [
  `aws ecs update-service ${ofCluster} --service server --desired-count 0 --output none`,
  `aws ecs wait services-stable ${ofCluster} --services server`,
]
const awsCreatedHostLookup =
  'aws ec2 describe-instances --region eu-west-1 --filters Name=tag:spyria:created-host,Values=spyria Name=instance-state-name,Values=pending,running,shutting-down,stopping,stopped --query Reservations[].Instances[].InstanceId --output json'

test('on AWS, remove stops Spyria, terminates the hosts it created, found by the tag of the deployment, and waits until they are gone before destroying', async () => {
  const deployment = deploymentOf('aws', awsServing)
  let lookupsUntilTerminated = 3
  let tofuRunsAtTermination: string[] = []
  const cloud = cloudOf({
    read: (line) => {
      if (line === snapshotLookup) return '[]'
      if (line !== awsCreatedHostLookup) return undefined
      if (lookupsUntilTerminated-- > 0) return '["i-0a1", "i-0b2"]'
      return '[]'
    },
    succeeds: (line) => {
      if (line.startsWith('aws ec2 terminate-instances')) tofuRunsAtTermination = [...deployment.tofuRuns]
      return true
    },
  })
  const clock = fakeClock()
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'aws', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
    clock,
  })
  expect(cloud.ran.slice(0, 7)).toEqual([
    ...awsServerStop,
    awsCreatedHostLookup,
    'aws ec2 terminate-instances --region eu-west-1 --instance-ids i-0a1 i-0b2 --output none',
    awsCreatedHostLookup,
    awsCreatedHostLookup,
    awsCreatedHostLookup,
  ])
  expect(tofuRunsAtTermination).toEqual(['init -input=false'])
  expect(clock.elapsed()).toBe(2 * 15_000)
  expect(deployment.tofuRuns).toEqual(['init -input=false', 'destroy -input=false -auto-approve'])
})

test('on AWS, with no host created, remove stops Spyria and terminates nothing; hosts that outlast the wait stop remove before destroying, with the step to run it again', async () => {
  const none = deploymentOf('aws', awsServing)
  const quiet = cloudOf({
    read: (line) => (line === awsCreatedHostLookup || line === snapshotLookup ? '[]' : undefined),
  })
  await removeCloud(flagsOf(none.folder, '--yes'), 'aws', { runner: quiet.runner, tofuIn: async () => none.tofu })
  expect(quiet.ran.slice(0, 3)).toEqual([...awsServerStop, awsCreatedHostLookup])
  expect(quiet.ran.filter((line) => line.startsWith('aws ec2 terminate-instances'))).toEqual([])

  const lingering = deploymentOf('aws', awsServing)
  const stuck = cloudOf({ read: (line) => (line === awsCreatedHostLookup ? '["i-0a1"]' : undefined) })
  const failure = await rejectionOf(
    removeCloud(flagsOf(lingering.folder, '--yes'), 'aws', {
      runner: stuck.runner,
      tofuIn: async () => lingering.tofu,
      clock: fakeClock(),
    }),
  )
  expect(String(failure)).toContain(
    'The runtime hosts Spyria created are not all gone yet: run spyria remove --cloud aws again later; it picks up from here',
  )
  expect(lingering.tofuRuns).toEqual(['init -input=false'])
})

test('on Google Cloud, remove deletes the server service, then the hosts it created, found by the label of the deployment, zone by zone with their disks, before destroying', async () => {
  const serving = [
    ...googleResources.map((each) =>
      each.type === 'google_cloud_run_v2_service'
        ? { ...each, values: { name: 'spyria-server', location: 'europe-west1' } }
        : each,
    ),
  ]
  const deployment = deploymentOf('gcp', serving)
  const lookup =
    'gcloud compute instances list --project acme --filter=labels.spyria-created-host=spyria --format=json(name,zone)'
  const zoneUrl = (zone: string) => `https://www.googleapis.com/compute/v1/projects/acme/zones/${zone}`
  let deleted = false
  const cloud = cloudOf({
    read: (line) => {
      if (line !== lookup) return undefined
      if (deleted) return '[]'
      return JSON.stringify([
        { name: 'spyria-created-a1', zone: zoneUrl('europe-west1-b') },
        { name: 'spyria-created-b2', zone: zoneUrl('europe-west1-c') },
        { name: 'spyria-created-c3', zone: zoneUrl('europe-west1-b') },
      ])
    },
    succeeds: (line) => {
      if (line.startsWith('gcloud compute instances delete')) deleted = deployment.tofuRuns.length === 1
      return true
    },
  })
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'gcp', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
    clock: fakeClock(),
  })
  const ofServer = 'spyria-server --region europe-west1 --project acme'
  expect(cloud.ran.slice(0, 6)).toEqual([
    `gcloud run services describe ${ofServer} --format=value(name)`,
    `gcloud run services delete ${ofServer} --quiet`,
    lookup,
    'gcloud compute instances delete spyria-created-a1 spyria-created-c3 --zone europe-west1-b --project acme --delete-disks=all --quiet',
    'gcloud compute instances delete spyria-created-b2 --zone europe-west1-c --project acme --delete-disks=all --quiet',
    lookup,
  ])
  expect(deleted).toBe(true)
  expect(deployment.state()).toEqual([])
})

test('on Google Cloud, a server service already deleted by an earlier run is not deleted again', async () => {
  const deployment = deploymentOf('gcp', [
    resource('google_cloud_run_v2_service.server', 'google_cloud_run_v2_service', {
      name: 'spyria-server',
      location: 'europe-west1',
    }),
  ])
  const cloud = cloudOf({
    read: (line) => (line.startsWith('gcloud compute instances list') ? '[]' : undefined),
    succeeds: (line) => !line.startsWith('gcloud run services describe'),
  })
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'gcp', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
  })
  expect(cloud.ran.filter((line) => line.startsWith('gcloud run services delete'))).toEqual([])
  expect(deployment.tofuRuns.at(-1)).toStartWith('destroy')
})

test('on Azure, remove unbinds the certificate, deletes the server app, then empties the resource group of created hosts, machines first, before destroying', async () => {
  const createdHostsGroup = '/subscriptions/sub-1/resourceGroups/spyria-created-hosts'
  const deployment = deploymentOf('azure', [
    ...azureResources,
    resource('azurerm_container_app.server', 'azurerm_container_app', { name: 'spyria-server', id: containerAppId }),
    resource('azurerm_resource_group.created_hosts', 'azurerm_resource_group', {
      name: 'spyria-created-hosts',
      id: createdHostsGroup,
    }),
  ])
  const ofCreatedHosts = '--subscription sub-1 --resource-group spyria-created-hosts'
  const lookup = `az resource list ${ofCreatedHosts} --query [].{id: id, type: type} -o json`
  const inGroup = (kind: string, name: string) => `${createdHostsGroup}/providers/${kind}/${name}`
  const machines = [
    { id: inGroup('Microsoft.Compute/disks', 'spyria-created-a1-disk'), type: 'Microsoft.Compute/disks' },
    {
      id: inGroup('Microsoft.Network/publicIPAddresses', 'spyria-created-a1'),
      type: 'Microsoft.Network/publicIPAddresses',
    },
    {
      id: inGroup('Microsoft.Network/networkInterfaces', 'spyria-created-a1'),
      type: 'Microsoft.Network/networkInterfaces',
    },
    {
      id: inGroup('Microsoft.Compute/virtualMachines', 'spyria-created-a1'),
      type: 'Microsoft.Compute/virtualMachines',
    },
  ]
  let left = machines
  const cloud = cloudOf({
    read: (line) => {
      if (line === bindingLookup) return '["SniEnabled"]'
      if (line === lookup) return JSON.stringify(left)
      return undefined
    },
    succeeds: (line) => {
      if (line.startsWith('az resource delete --ids'))
        left = left.filter((machine) => !line.split(' ').includes(machine.id))
      return true
    },
  })
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'azure', {
    runner: cloud.runner,
    tofuIn: async () => deployment.tofu,
    clock: fakeClock(),
  })
  const [disk, publicIp, networkInterface, machine] = machines.map((each) => each.id)
  expect(cloud.ran).toEqual([
    bindingLookup,
    `az containerapp hostname delete ${ofApp} --hostname spyria.example.com --yes -o none`,
    `az containerapp show ${ofApp} --query id -o tsv`,
    `az containerapp delete ${ofApp} --yes -o none`,
    lookup,
    `az resource delete --ids ${machine} -o none`,
    `az resource delete --ids ${networkInterface} -o none`,
    `az resource delete --ids ${disk} ${publicIp} -o none`,
    lookup,
  ])
  expect(deployment.tofuRuns).toEqual(['init -input=false', 'destroy -input=false -auto-approve'])
})
