import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type StateBackend = Record<string, string>
type ReadCommand = (command: string[]) => string | undefined
export type RunCommand = (command: string[]) => boolean
type CommandLine = {
  read: ReadCommand
  run: RunCommand
  check: RunCommand
  wait: (milliseconds: number) => void
}
type CloudName = 'aws' | 'azure' | 'gcp'

export const stateFileName = 'state.tf.json'
const backendTypes: Record<CloudName, string> = { aws: 's3', azure: 'azurerm', gcp: 'gcs' }
const booleanSettings = ['use_lockfile', 'encrypt', 'use_azuread_auth', 'use_msi']

export const backendFileOf = (cloud: CloudName, backend: StateBackend) =>
  `${JSON.stringify(
    {
      terraform: {
        backend: {
          [backendTypes[cloud]]: Object.fromEntries(
            Object.entries(backend).map(([name, value]) => [
              name,
              booleanSettings.includes(name) ? value === 'true' : value,
            ]),
          ),
        },
      },
    },
    null,
    2,
  )}\n`

export const hasOwnBackend = (folder: string) =>
  readdirSync(folder)
    .filter((file) => (file.endsWith('.tf') || file.endsWith('.tf.json')) && file !== stateFileName)
    .some((file) => /^\s*backend\s+"|"backend"\s*:/m.test(readFileSync(join(folder, file), 'utf8')))

const required = (value: string | undefined, what: string) => {
  if (!value) throw new Error(`${what} did not answer: sign in to the cloud's command line, then run this again`)
  return value
}

const mustRun = (run: RunCommand, command: string[], what: string) => {
  if (!run(command)) throw new Error(`${what} failed: the command above says why`)
}

const roleWaitMilliseconds = 5 * 60_000
const roleRetryMilliseconds = 15_000

const awsBackendOf = (settings: Record<string, unknown>, { read, run, check }: CommandLine): StateBackend => {
  const region = String(settings.region)
  const account = required(
    read(['aws', 'sts', 'get-caller-identity', '--query', 'Account', '--output', 'text']),
    'aws sts get-caller-identity',
  )
  const bucket = `spyria-state-${account}-${region}`
  if (!check(['aws', 's3api', 'head-bucket', '--bucket', bucket, '--expected-bucket-owner', account])) {
    mustRun(
      run,
      [
        'aws',
        's3api',
        'create-bucket',
        '--bucket',
        bucket,
        '--region',
        region,
        ...(region === 'us-east-1' ? [] : ['--create-bucket-configuration', `LocationConstraint=${region}`]),
      ],
      `Creating the state bucket ${bucket}`,
    )
    mustRun(
      run,
      ['aws', 's3api', 'put-bucket-versioning', '--bucket', bucket, '--versioning-configuration', 'Status=Enabled'],
      'Turning on the versions of the state bucket',
    )
    mustRun(
      run,
      [
        'aws',
        's3api',
        'put-public-access-block',
        '--bucket',
        bucket,
        '--public-access-block-configuration',
        'BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true',
      ],
      'Closing the state bucket to the public',
    )
  }
  return { bucket, key: `${settings.hostname}/terraform.tfstate`, region, use_lockfile: 'true', encrypt: 'true' }
}

export const azureStateAccountOf = (subscription: string) =>
  `spyriastate${createHash('sha256').update(subscription).digest('hex').slice(0, 12)}`

const azureBackendOf = (settings: Record<string, unknown>, { read, run, check, wait }: CommandLine): StateBackend => {
  const subscription = String(settings.subscription_id)
  const location = String(settings.location)
  const group = 'spyria-state'
  const account = azureStateAccountOf(subscription)
  const container = 'tofu-state'
  if (!check(['az', 'group', 'show', '--subscription', subscription, '-n', group, '-o', 'none']))
    mustRun(
      run,
      ['az', 'group', 'create', '--subscription', subscription, '-n', group, '-l', location, '-o', 'none'],
      `Creating the resource group ${group}`,
    )
  if (
    !check([
      'az',
      'storage',
      'account',
      'show',
      '--subscription',
      subscription,
      '-n',
      account,
      '-g',
      group,
      '-o',
      'none',
    ])
  )
    mustRun(
      run,
      [
        ...['az', 'storage', 'account', 'create', '--subscription', subscription, '-n', account, '-g', group],
        ...['-l', location, '--sku', 'Standard_LRS', '--min-tls-version', 'TLS1_2'],
        ...['--allow-blob-public-access', 'false', '--allow-shared-key-access', 'false', '-o', 'none'],
      ],
      `Creating the state storage account ${account}`,
    )
  const scope = required(
    read([
      'az',
      'storage',
      'account',
      'show',
      '--subscription',
      subscription,
      '-n',
      account,
      '-g',
      group,
      '--query',
      'id',
      '-o',
      'tsv',
    ]),
    'az storage account show',
  )
  const me = signedInPrincipalOf(read)
  check([
    ...['az', 'role', 'assignment', 'create', '--assignee-object-id', me.id, '--assignee-principal-type', me.type],
    ...['--role', 'Storage Blob Data Contributor', '--scope', scope, '-o', 'none'],
  ])
  const createContainer = [
    ...['az', 'storage', 'container', 'create', '--name', container, '--account-name', account],
    ...['--auth-mode', 'login', '-o', 'none'],
  ]
  for (let waited = 0; !check(createContainer); waited += roleRetryMilliseconds) {
    if (waited >= roleWaitMilliseconds) mustRun(run, createContainer, `Creating the state container ${container}`)
    wait(roleRetryMilliseconds)
  }
  return {
    resource_group_name: group,
    storage_account_name: account,
    container_name: container,
    key: `${settings.hostname}.tfstate`,
    use_azuread_auth: 'true',
    subscription_id: subscription,
  }
}

const gcpBackendOf = (settings: Record<string, unknown>, { read, run }: CommandLine): StateBackend => {
  const project = String(settings.project)
  const bucket = `${project}-spyria-state`
  const projectBuckets = read([
    ...['gcloud', 'storage', 'buckets', 'list', '--project', project],
    ...['--filter', `name=${bucket}`, '--format', 'value(name)'],
  ])
  if (!projectBuckets?.split('\n').includes(bucket)) {
    mustRun(
      run,
      [
        ...['gcloud', 'storage', 'buckets', 'create', `gs://${bucket}`, '--project', project],
        ...['--location', String(settings.region), '--uniform-bucket-level-access', '--public-access-prevention'],
      ],
      `Creating the state bucket ${bucket}`,
    )
    mustRun(
      run,
      ['gcloud', 'storage', 'buckets', 'update', `gs://${bucket}`, '--versioning'],
      'Turning on the versions of the state bucket',
    )
  }
  return { bucket, prefix: String(settings.hostname) }
}

export const stateBackendOf = (
  cloud: CloudName,
  settings: Record<string, unknown>,
  commandLine: CommandLine,
): StateBackend => ({ aws: awsBackendOf, azure: azureBackendOf, gcp: gcpBackendOf })[cloud](settings, commandLine)

export const signedInPrincipalOf = (read: ReadCommand) => {
  if (read(['az', 'account', 'show', '--query', 'user.type', '-o', 'tsv']) !== 'servicePrincipal')
    return {
      id: required(
        read(['az', 'ad', 'signed-in-user', 'show', '--query', 'id', '-o', 'tsv']),
        'az ad signed-in-user show',
      ),
      type: 'User',
    }
  const appId = required(read(['az', 'account', 'show', '--query', 'user.name', '-o', 'tsv']), 'az account show')
  return {
    id: required(read(['az', 'ad', 'sp', 'show', '--id', appId, '--query', 'id', '-o', 'tsv']), 'az ad sp show'),
    type: 'ServicePrincipal',
  }
}
