import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { archiveSourceOf, cloudUpgrade } from './cloud-upgrade.ts'

const example = `module "control_plane" {
  source         = "../../modules/aws/control-plane"
  spyria_version = var.spyria_version
}
`
const upgradeWith = (environment: Record<string, string>, requested = '1.4.0', published = true) => {
  const runs: { command: string; folder: string; version?: string }[] = []
  const fetched: string[] = []
  const upgrade = cloudUpgrade('aws', requested, {
    environment: { TF_VAR_spyria_version: '1.3.0', ...environment },
    fetchText: async (url) => {
      fetched.push(url)
      return example
    },
    run: (command, folder, tofuEnvironment) => {
      runs.push({ command: command.join(' '), folder, version: tofuEnvironment.TF_VAR_spyria_version })
      return 0
    },
    isPublished: async () => published,
    latest: async () => '1.5.0',
  })
  return { runs, fetched, upgrade }
}
const backend = JSON.stringify({
  bucket: 'spyria-state',
  key: 'spyria.example.com/terraform.tfstate',
  region: 'eu-west-1',
})

test('the upgrade job applies the root module of the new release, with its modules from the release archive, on the state of the install', async () => {
  const { runs, fetched, upgrade } = upgradeWith({ SPYRIA_STATE_BACKEND: backend })
  await upgrade
  expect(fetched).toEqual(['https://raw.githubusercontent.com/Camil-H/spyria/v1.4.0/deploy/tofu/examples/aws/main.tf'])
  expect(runs.map(({ command, version }) => [command, version])).toEqual([
    ['tofu init -input=false', '1.4.0'],
    ['tofu apply -input=false -auto-approve', '1.4.0'],
  ])
  const folder = runs[0]?.folder ?? ''
  expect(readFileSync(join(folder, 'main.tf'), 'utf8')).toContain(
    `source         = "${archiveSourceOf('1.4.0')('aws/control-plane')}"`,
  )
  expect(archiveSourceOf('1.4.0')('aws/control-plane')).toBe(
    'https://github.com/Camil-H/spyria/archive/refs/tags/v1.4.0.tar.gz//spyria-1.4.0/deploy/tofu/modules/aws/control-plane',
  )
  expect(JSON.parse(readFileSync(join(folder, 'state.tf.json'), 'utf8')).terraform.backend.s3.bucket).toBe(
    'spyria-state',
  )
})

test('without a version the job upgrades to the latest release', async () => {
  const runs: string[] = []
  await cloudUpgrade('gcp', undefined, {
    environment: { TF_VAR_spyria_version: '1.3.0', SPYRIA_STATE_BACKEND: JSON.stringify({ bucket: 'b', prefix: 'p' }) },
    fetchText: async () => example,
    run: (_command, _folder, environment) => {
      runs.push(environment.TF_VAR_spyria_version ?? '')
      return 0
    },
    isPublished: async () => true,
    latest: async () => '1.5.0',
  })
  expect(runs).toEqual(['1.5.0', '1.5.0'])
})

test.each([
  ['1.3.0', true, 'it upgrades only to a newer release, not 1.3.0'],
  ['1.2.0', true, 'it upgrades only to a newer release, not 1.2.0'],
  ['1.4.0-rc.1', true, 'it upgrades only to a newer release'],
  ['1.4.0', false, '1.4.0 is not a published release of Spyria'],
])('the job refuses %p (published: %p) before touching anything', async (version, published, reason) => {
  const { runs, fetched, upgrade } = upgradeWith({ SPYRIA_STATE_BACKEND: backend }, version, published)
  expect(
    await upgrade.then(
      () => 'upgraded',
      (error: Error) => error.message,
    ),
  ).toContain(reason)
  expect(runs).toEqual([])
  expect(fetched).toEqual([])
})

test('on Azure the job reaches the state with its managed identity', async () => {
  const runs: string[] = []
  await cloudUpgrade('azure', '1.4.0', {
    environment: {
      TF_VAR_spyria_version: '1.3.0',
      ARM_CLIENT_ID: 'job-identity',
      SPYRIA_STATE_BACKEND: JSON.stringify({ storage_account_name: 'a', use_azuread_auth: 'true' }),
    },
    fetchText: async () => example,
    run: (_command, folder) => {
      runs.push(readFileSync(join(folder, 'state.tf.json'), 'utf8'))
      return 0
    },
    isPublished: async () => true,
  })
  expect(JSON.parse(runs[0] ?? '{}').terraform.backend.azurerm).toEqual({
    storage_account_name: 'a',
    use_azuread_auth: true,
    use_msi: true,
    client_id: 'job-identity',
  })
})
