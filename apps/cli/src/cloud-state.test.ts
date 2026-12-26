import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootModuleOf } from './cloud.ts'
import { azureStateAccountOf, backendFileOf, hasOwnBackend, stateBackendOf } from './cloud-state.ts'

const folder = mkdtempSync(join(tmpdir(), 'spyria-cloud-state-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const commandLine = (answers: Record<string, string>, failing: string[] = []) => {
  const ran: string[] = []
  const waits: number[] = []
  const run = (command: string[]) => {
    ran.push(command.join(' '))
    return !failing.some((prefix) => command.join(' ').startsWith(prefix))
  }
  return {
    ran,
    waits,
    read: (command: string[]) => answers[command.slice(0, 3).join(' ')] ?? answers[command.join(' ')],
    run,
    check: run,
    wait: (milliseconds: number) => void waits.push(milliseconds),
  }
}

test('the backend file names the backend of the cloud and writes its switches as booleans', () => {
  expect(
    JSON.parse(backendFileOf('aws', { bucket: 'b', key: 'k', region: 'eu-west-1', use_lockfile: 'true' })),
  ).toEqual({
    terraform: { backend: { s3: { bucket: 'b', key: 'k', region: 'eu-west-1', use_lockfile: true } } },
  })
  expect(Object.keys(JSON.parse(backendFileOf('gcp', { bucket: 'b', prefix: 'p' })).terraform.backend)).toEqual(['gcs'])
})

test('the root module of every cloud, with its state_backend variable, names no backend of its own', () => {
  for (const cloud of ['aws', 'azure', 'gcp'] as const) {
    writeFileSync(join(folder, 'main.tf'), rootModuleOf(cloud, '1.4.0'))
    expect(hasOwnBackend(folder)).toBe(false)
  }
})

test('a folder whose own files name a backend keeps it', () => {
  writeFileSync(join(folder, 'main.tf'), 'module "control_plane" {}\n')
  expect(hasOwnBackend(folder)).toBe(false)
  writeFileSync(join(folder, 'state.tf.json'), backendFileOf('aws', { bucket: 'b' }))
  expect(hasOwnBackend(folder)).toBe(false)
  writeFileSync(join(folder, 'backend.tf'), 'terraform {\n  backend "http" {}\n}\n')
  expect(hasOwnBackend(folder)).toBe(true)
})

test('on AWS the state goes to a versioned private bucket of the account and region, created once', () => {
  const settings = { region: 'eu-west-1', hostname: 'spyria.example.com' }
  const missing = commandLine({ 'aws sts get-caller-identity': '123456789012' }, ['aws s3api head-bucket'])
  expect(stateBackendOf('aws', settings, missing)).toEqual({
    bucket: 'spyria-state-123456789012-eu-west-1',
    key: 'spyria.example.com/terraform.tfstate',
    region: 'eu-west-1',
    use_lockfile: 'true',
    encrypt: 'true',
  })
  expect(missing.ran.map((command) => command.split(' ').slice(0, 3).join(' '))).toEqual([
    'aws s3api head-bucket',
    'aws s3api create-bucket',
    'aws s3api put-bucket-versioning',
    'aws s3api put-public-access-block',
  ])
  const existing = commandLine({ 'aws sts get-caller-identity': '123456789012' })
  stateBackendOf('aws', settings, existing)
  expect(existing.ran).toEqual([
    'aws s3api head-bucket --bucket spyria-state-123456789012-eu-west-1 --expected-bucket-owner 123456789012',
  ])
})

test('on AWS a state bucket of that name owned by another account is never used, so setup stops', () => {
  const settings = { region: 'eu-west-1', hostname: 'spyria.example.com' }
  const squatted = commandLine({ 'aws sts get-caller-identity': '123456789012' }, [
    'aws s3api head-bucket',
    'aws s3api create-bucket',
  ])
  expect(() => stateBackendOf('aws', settings, squatted)).toThrow(
    'Creating the state bucket spyria-state-123456789012-eu-west-1 failed',
  )
})

test('on Azure the state goes to a storage account named after the subscription, reached with Entra ID only', () => {
  const answers = {
    'az account show': 'tenant-id',
    'az storage account': '/subscriptions/s/resourceGroups/spyria-state/providers/Microsoft.Storage/storageAccounts/x',
    'az ad signed-in-user': 'my-object-id',
  }
  const { read, run, ran } = commandLine(answers, ['az group show', 'az storage account show'])
  expect(
    stateBackendOf(
      'azure',
      { subscription_id: 'sub', location: 'westeurope', hostname: 'h' },
      { read, run, check: run, wait: () => {} },
    ),
  ).toEqual({
    resource_group_name: 'spyria-state',
    storage_account_name: azureStateAccountOf('sub'),
    container_name: 'tofu-state',
    key: 'h.tfstate',
    use_azuread_auth: 'true',
    subscription_id: 'sub',
  })
  expect(azureStateAccountOf('sub')).toMatch(/^[a-z0-9]{3,24}$/)
  expect(ran.some((command) => command.includes('--allow-shared-key-access false'))).toBe(true)
  expect(ran.some((command) => command.includes('Storage Blob Data Contributor'))).toBe(true)
  expect(ran.some((command) => command.startsWith('az group create'))).toBe(true)
})

test('on Azure an existing state resource group is kept where it is, even when the deployment moves to another region', () => {
  const answers = {
    'az account show': 'user',
    'az storage account': '/subscriptions/s/resourceGroups/spyria-state/providers/Microsoft.Storage/storageAccounts/x',
    'az ad signed-in-user': 'my-object-id',
  }
  const existing = commandLine(answers)
  stateBackendOf(
    'azure',
    { subscription_id: 'sub', location: 'centralus', hostname: 'h' },
    { ...existing, wait: () => {} },
  )
  expect(existing.ran.some((command) => command.startsWith('az group create'))).toBe(false)
})

test('on Google Cloud the state goes to a bucket of the project, and a failed creation stops setup', () => {
  const created = commandLine({})
  expect(stateBackendOf('gcp', { project: 'acme', region: 'europe-west1', hostname: 'h' }, created)).toEqual({
    bucket: 'acme-spyria-state',
    prefix: 'h',
  })
  const refused = commandLine({}, ['gcloud storage buckets'])
  expect(() => stateBackendOf('gcp', { project: 'acme', region: 'europe-west1', hostname: 'h' }, refused)).toThrow(
    'Creating the state bucket acme-spyria-state failed',
  )
})

test('on Google Cloud the state bucket is used only when the project lists it as its own', () => {
  const settings = { project: 'acme', region: 'europe-west1', hostname: 'h' }
  const owned = commandLine({ 'gcloud storage buckets': 'acme-spyria-state' })
  expect(stateBackendOf('gcp', settings, owned)).toEqual({ bucket: 'acme-spyria-state', prefix: 'h' })
  expect(owned.ran).toEqual([])
  const squatted = commandLine({ 'gcloud storage buckets': 'acme-spyria-state-old' }, ['gcloud storage buckets create'])
  expect(() => stateBackendOf('gcp', settings, squatted)).toThrow('Creating the state bucket acme-spyria-state failed')
})

test('on Azure a service principal is granted the state as a service principal, and the container is retried while its role propagates', () => {
  const answers = {
    'az account show --query user.type -o tsv': 'servicePrincipal',
    'az account show --query user.name -o tsv': 'app-id',
    'az ad sp': 'sp-object-id',
    'az storage account': '/subscriptions/s/resourceGroups/spyria-state/providers/Microsoft.Storage/storageAccounts/x',
  }
  let refusals = 2
  const line = commandLine(answers)
  const check = (command: string[]) => {
    line.ran.push(command.join(' '))
    if (command.includes('container') && refusals > 0) {
      refusals--
      return false
    }
    return true
  }
  stateBackendOf('azure', { subscription_id: 'sub', location: 'westeurope', hostname: 'h' }, { ...line, check })
  expect(line.ran.find((command) => command.includes('role assignment'))).toContain(
    '--assignee-object-id sp-object-id --assignee-principal-type ServicePrincipal',
  )
  expect(line.ran.filter((command) => command.includes('container create'))).toHaveLength(3)
  expect(line.waits).toEqual([15_000, 15_000])
})
