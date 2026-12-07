import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { azureStateAccountOf, backendFileOf, hasOwnBackend, stateBackendOf } from './cloud-state.ts'

const folder = mkdtempSync(join(tmpdir(), 'spyria-cloud-state-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))

const commandLine = (answers: Record<string, string>, failing: string[] = []) => {
  const ran: string[] = []
  return {
    ran,
    read: (command: string[]) => answers[command.slice(0, 3).join(' ')],
    run: (command: string[]) => {
      ran.push(command.join(' '))
      return !failing.some((prefix) => command.join(' ').startsWith(prefix))
    },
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
  expect(stateBackendOf('aws', settings, missing.read, missing.run)).toEqual({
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
  stateBackendOf('aws', settings, existing.read, existing.run)
  expect(existing.ran).toEqual(['aws s3api head-bucket --bucket spyria-state-123456789012-eu-west-1'])
})

test('on Azure the state goes to a storage account named after the subscription, reached with Entra ID only', () => {
  const answers = {
    'az account show': 'tenant-id',
    'az storage account': '/subscriptions/s/resourceGroups/spyria-state/providers/Microsoft.Storage/storageAccounts/x',
    'az ad signed-in-user': 'my-object-id',
  }
  const { read, run, ran } = commandLine(answers, ['az storage account show'])
  expect(stateBackendOf('azure', { subscription_id: 'sub', location: 'westeurope', hostname: 'h' }, read, run)).toEqual(
    {
      resource_group_name: 'spyria-state',
      storage_account_name: azureStateAccountOf('sub'),
      container_name: 'tofu-state',
      key: 'h.tfstate',
      use_azuread_auth: 'true',
      subscription_id: 'sub',
      tenant_id: 'tenant-id',
    },
  )
  expect(azureStateAccountOf('sub')).toMatch(/^[a-z0-9]{3,24}$/)
  expect(ran.some((command) => command.includes('--allow-shared-key-access false'))).toBe(true)
  expect(ran.some((command) => command.includes('Storage Blob Data Contributor'))).toBe(true)
})

test('on Google Cloud the state goes to a bucket of the project, and a failed creation stops setup', () => {
  const created = commandLine({}, ['gcloud storage buckets describe'])
  expect(
    stateBackendOf('gcp', { project: 'acme', region: 'europe-west1', hostname: 'h' }, created.read, created.run),
  ).toEqual({
    bucket: 'acme-spyria-state',
    prefix: 'h',
  })
  const refused = commandLine({}, ['gcloud storage buckets'])
  expect(() =>
    stateBackendOf('gcp', { project: 'acme', region: 'europe-west1', hostname: 'h' }, refused.read, refused.run),
  ).toThrow('Creating the state bucket acme-spyria-state failed')
})
