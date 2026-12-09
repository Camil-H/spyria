import './testing/plain-output.ts'
import { afterAll, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Cloud, CommandRunner } from './cloud.ts'
import type { Clock } from './cloud-https.ts'
import { googleAddressWait, removeCloud, type Tofu } from './cloud-remove.ts'
import { parseFlags } from './flags.ts'

const rejectionOf = (promise: Promise<unknown>) => promise.catch((error: unknown) => error)

const root = mkdtempSync(join(tmpdir(), 'spyria-remove-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

type Resource = { address: string; mode: string; type: string; values: Record<string, unknown> }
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
      state = targets.length > 0 ? state.filter((resource) => !targets.includes(resource.address)) : []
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
      if (line === 'tofu version -json') return '{"terraform_version":"1.10.5"}'
      ran.push(line)
      return read(line)
    },
  }
  return { runner, ran }
}

const resource = (address: string, type: string, values: Record<string, unknown> = {}): Resource => ({
  address: `module.control_plane.${address}`,
  mode: 'managed',
  type,
  values,
})

const flagsOf = (folder: string, ...more: string[]) => parseFlags(['remove', '--folder', folder, ...more])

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

test('on AWS, remove turns off the database protection, destroys, deletes the final backup, then the state and its bucket once empty', async () => {
  const deployment = deploymentOf('aws', awsResources, awsBackend)
  const cloud = cloudOf({
    read: (line) =>
      line.startsWith('aws s3api list-object-versions')
        ? JSON.stringify({
            Versions: [
              { Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v1' },
              { Key: 'spyria.example.com/terraform.tfstate.tflock', VersionId: 'v2' },
              { Key: 'spyria.example.com/terraform.tfstate-other', VersionId: 'v3' },
            ],
            DeleteMarkers: [{ Key: 'spyria.example.com/terraform.tfstate', VersionId: 'v4' }],
          })
        : undefined,
  })
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'aws', {
    runner: cloud.runner,
    tofuIn: () => deployment.tofu,
    clock: fakeClock(),
  })
  expect(deployment.tofuRuns).toEqual(['init -input=false', 'destroy -input=false -auto-approve'])
  expect(deployment.state()).toEqual([])
  const ofSnapshot = '--region eu-west-1 --db-snapshot-identifier spyria-final'
  const ofBucket = '--bucket spyria-state-123-eu-west-1 --region eu-west-1'
  expect(cloud.ran).toEqual([
    'aws rds modify-db-instance --region eu-west-1 --db-instance-identifier spyria --no-deletion-protection --apply-immediately --output none',
    `aws rds describe-db-snapshots ${ofSnapshot}`,
    `aws rds wait db-snapshot-available ${ofSnapshot}`,
    `aws rds delete-db-snapshot ${ofSnapshot} --output none`,
    `aws s3api list-object-versions ${ofBucket} --prefix spyria.example.com/terraform.tfstate --output json`,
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

test('with --keep-backups on AWS, the final backup stays; a state bucket other deployments use stays too', async () => {
  const deployment = deploymentOf('aws', awsResources, awsBackend)
  const cloud = cloudOf({ succeeds: (line) => !line.startsWith('aws s3api delete-bucket') })
  const printed = spyOn(console, 'log')
  await removeCloud(flagsOf(deployment.folder, '--yes', '--keep-backups'), 'aws', {
    runner: cloud.runner,
    tofuIn: () => deployment.tofu,
    clock: fakeClock(),
  })
  const output = printed.mock.calls.flat().join('\n')
  printed.mockRestore()
  expect(cloud.ran.filter((line) => line.includes('snapshot'))).toEqual([])
  expect(output).toContain('Kept spyria-state-123-eu-west-1, which holds the state of another deployment.')
  expect(output).toContain('the final backup of the database, spyria-final, until you delete it in RDS')
})

const googleResources = [
  resource('google_sql_database_instance.postgres', 'google_sql_database_instance', {
    name: 'spyria',
    settings: [{ deletion_protection_enabled: true }],
  }),
  resource('google_cloud_run_v2_service.server', 'google_cloud_run_v2_service'),
  resource('google_compute_global_address.public', 'google_compute_global_address', { purpose: '' }),
  resource('google_compute_global_address.database_peering', 'google_compute_global_address', {
    purpose: 'VPC_PEERING',
  }),
  resource('google_service_networking_connection.database', 'google_service_networking_connection'),
  resource('google_compute_subnetwork.main', 'google_compute_subnetwork', { name: 'spyria' }),
  resource('google_compute_network.main', 'google_compute_network', { name: 'spyria' }),
]
const googleBackend = { gcs: { bucket: 'acme-spyria-state', prefix: 'spyria.example.com' } }
const serverlessAddress = 'https://www.googleapis.com/compute/v1/projects/acme/regions/europe-west1/subnetworks/spyria'

test('on Google Cloud, remove destroys all but the network, deletes the peering once Google lets it, waits for the Cloud Run addresses, then destroys the network', async () => {
  const deployment = deploymentOf('gcp', googleResources, googleBackend)
  let peeringRefusals = 2
  let addressChecks = 0
  const cloud = cloudOf({
    read: (line) => {
      if (line.startsWith('gcloud compute networks peerings list')) return 'servicenetworking-googleapis-com'
      if (line.startsWith('gcloud compute addresses list')) return ++addressChecks <= 90 ? serverlessAddress : undefined
      return undefined
    },
    succeeds: (line) => !line.startsWith('gcloud compute networks peerings delete') || peeringRefusals-- <= 0,
  })
  const clock = fakeClock()
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'gcp', {
    runner: cloud.runner,
    tofuIn: () => deployment.tofu,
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
  expect(cloud.ran.slice(-2)).toEqual([
    'gcloud storage rm --recursive --all-versions gs://acme-spyria-state/spyria.example.com',
    'gcloud storage buckets delete gs://acme-spyria-state --quiet',
  ])
  expect(clock.elapsed()).toBe((2 + 89) * 60_000)
})

test('on Google Cloud, addresses Google still holds after the wait stop remove with the step to run it again, which picks up from the network', async () => {
  const deployment = deploymentOf('gcp', googleResources, googleBackend)
  let released = false
  const cloud = cloudOf({
    read: (line) => (line.startsWith('gcloud compute addresses list') && !released ? serverlessAddress : undefined),
  })
  const failure = await rejectionOf(
    removeCloud(flagsOf(deployment.folder, '--yes', '--keep-backups'), 'gcp', {
      runner: cloud.runner,
      tofuIn: () => deployment.tofu,
      clock: fakeClock(),
    }),
  )
  expect(String(failure)).toContain('run spyria remove --cloud gcp again later; it picks up from here')
  expect(cloud.ran[0]).toContain('--no-deletion-protection --retain-backups-on-delete --final-backup')
  expect(deployment.state().map((left) => left.type)).toEqual([
    'google_compute_global_address',
    'google_service_networking_connection',
    'google_compute_subnetwork',
    'google_compute_network',
  ])
  expect(existsSync(join(deployment.folder, 'state.tf.json'))).toBe(true)
  released = true
  const confirmations: string[] = []
  await removeCloud(flagsOf(deployment.folder), 'gcp', {
    runner: cloud.runner,
    tofuIn: () => deployment.tofu,
    clock: fakeClock(),
    answerTo: (question) => {
      confirmations.push(question)
      return 'spyria.example.com'
    },
  })
  expect(confirmations).toEqual(['Type spyria.example.com to remove it'])
  expect(deployment.tofuRuns.slice(-1)).toEqual(['destroy -input=false -auto-approve'])
  expect(deployment.state()).toEqual([])
  expect(googleAddressWait).toBe(3 * 60 * 60_000)
})

const azureResources = [
  resource('azurerm_container_app_custom_domain.hostname[0]', 'azurerm_container_app_custom_domain', {
    name: 'spyria.example.com',
    container_app_id: '/subscriptions/s/resourceGroups/spyria/providers/Microsoft.App/containerApps/spyria-server',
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
    subscription_id: 's',
  },
}

test('on Azure, remove unbinds the certificate before destroying, then deletes the state account and its group once they hold nothing else', async () => {
  const deployment = deploymentOf('azure', azureResources, azureBackend)
  const cloud = cloudOf({
    read: (line) => {
      if (line.startsWith('az containerapp hostname list')) return 'SniEnabled'
      if (line.startsWith('az storage blob list') || line.startsWith('az resource list')) return '0'
      return undefined
    },
  })
  await removeCloud(flagsOf(deployment.folder, '--yes'), 'azure', {
    runner: cloud.runner,
    tofuIn: () => deployment.tofu,
    clock: fakeClock(),
  })
  const ofApp = '--resource-group spyria --name spyria-server'
  const ofContainer = '--account-name spyriastate0123 --container-name tofu-state --auth-mode login'
  const ofGroup = '--subscription s --resource-group spyria-state'
  expect(cloud.ran).toEqual([
    `az containerapp hostname list ${ofApp} --query [?name=='spyria.example.com'].bindingType -o tsv`,
    `az containerapp hostname delete ${ofApp} --hostname spyria.example.com --yes -o none`,
    `az storage blob delete ${ofContainer} --name spyria.example.com.tfstate`,
    `az storage blob list ${ofContainer} --query length(@) -o tsv`,
    `az storage account delete ${ofGroup} --name spyriastate0123 --yes`,
    `az resource list ${ofGroup} --query length(@) -o tsv`,
    'az group delete --subscription s --name spyria-state --yes',
  ])
  expect(deployment.tofuRuns).toEqual(['init -input=false', 'destroy -input=false -auto-approve'])
})

test('Azure refuses --keep-backups before touching anything, since it deletes the backups of a deleted database', async () => {
  const deployment = deploymentOf('azure', azureResources, azureBackend)
  const cloud = cloudOf()
  const failure = await rejectionOf(
    removeCloud(flagsOf(deployment.folder, '--keep-backups'), 'azure', {
      runner: cloud.runner,
      tofuIn: () => deployment.tofu,
    }),
  )
  expect(String(failure)).toContain('Azure deletes the backups of a deleted database')
  expect(deployment.tofuRuns).toEqual([])
  expect(cloud.ran).toEqual([])
})

test('nothing is removed without the hostname typed back, or without --yes when unattended', async () => {
  const deployment = deploymentOf('aws', awsResources, awsBackend)
  const cloud = cloudOf()
  const tools = { runner: cloud.runner, tofuIn: () => deployment.tofu }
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
    removeCloud(flagsOf(deployment.folder, '--yes'), 'aws', { runner: cloud.runner, tofuIn: () => deployment.tofu }),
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
    tofuIn: () => deployment.tofu,
  })
  expect(deployment.tofuRuns).toEqual(['init -input=false'])
  expect(cloud.ran).toEqual([])
  expect(existsSync(join(deployment.folder, 'backend.tf'))).toBe(true)
})
