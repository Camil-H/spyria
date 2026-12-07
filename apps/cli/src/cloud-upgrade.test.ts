import { afterAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { archiveSourceOf, cloudUpgrade, startTokenBridge } from './cloud-upgrade.ts'

const example = `module "control_plane" {
  source         = "../../modules/aws/control-plane"
  spyria_version = var.spyria_version
}
`
const backend = JSON.stringify({
  bucket: 'spyria-state',
  key: 'spyria.example.com/terraform.tfstate',
  region: 'eu-west-1',
})
type Run = { command: string; folder: string; environment: Record<string, string | undefined> }
const upgradeWith = ({
  environment = { SPYRIA_STATE_BACKEND: backend } as Record<string, string>,
  requested = '1.4.0' as string | null,
  running = undefined as string | undefined,
  published = true,
  cloud = 'aws' as 'aws' | 'azure' | 'gcp',
  onRun = (_run: Run) => {},
} = {}) => {
  const runs: Run[] = []
  const fetched: string[] = []
  const upgrade = cloudUpgrade(cloud, requested ?? undefined, running, {
    environment: { TF_VAR_spyria_version: '1.3.0', ...environment },
    fetchText: async (url) => {
      fetched.push(url)
      return example
    },
    run: async (command, folder, tofuEnvironment) => {
      const run = { command: command.join(' '), folder, environment: tofuEnvironment }
      runs.push(run)
      onRun(run)
      return 0
    },
    isPublished: async () => published,
    latest: async () => '1.5.0',
  })
  return { runs, fetched, upgrade }
}
const outcome = (promise: Promise<unknown>) =>
  promise.then(
    () => 'upgraded',
    (error: Error) => error.message,
  )

test('the upgrade job applies the root module of the new release, with its modules from the release archive, on the state of the install', async () => {
  const { runs, fetched, upgrade } = upgradeWith()
  await upgrade
  expect(fetched).toEqual(['https://raw.githubusercontent.com/Camil-H/spyria/v1.4.0/deploy/tofu/examples/aws/main.tf'])
  expect(runs.map(({ command, environment }) => [command, environment.TF_VAR_spyria_version])).toEqual([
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
  const { runs, upgrade } = upgradeWith({ requested: null })
  await upgrade
  expect(runs.map(({ environment }) => environment.TF_VAR_spyria_version)).toEqual(['1.5.0', '1.5.0'])
})

test('the job compares with the version the server runs, so a retry after a job that changed itself goes through', async () => {
  const { runs, upgrade } = upgradeWith({
    environment: { SPYRIA_STATE_BACKEND: backend, TF_VAR_spyria_version: '1.4.0' },
    running: '1.3.0',
  })
  expect(await outcome(upgrade)).toBe('upgraded')
  expect(runs).toHaveLength(2)
})

test.each([
  ['1.3.0', true, 'it upgrades only to a newer release, not 1.3.0'],
  ['1.2.0', true, 'it upgrades only to a newer release, not 1.2.0'],
  ['1.4.0-rc.1', true, 'it upgrades only to a newer release'],
  ['1.4.0', false, '1.4.0 is not a published release of Spyria'],
])('the job refuses %p (published: %p) before touching anything', async (requested, published, reason) => {
  const { runs, fetched, upgrade } = upgradeWith({ requested, published })
  expect(await outcome(upgrade)).toContain(reason)
  expect(runs).toEqual([])
  expect(fetched).toEqual([])
})

const identityEndpoint = Bun.serve({
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    if (request.headers.get('x-identity-header') !== 'identity-header') return new Response('refused', { status: 401 })
    return Response.json({
      access_token: `token-for-${url.searchParams.get('resource')}-${url.searchParams.get('client_id')}`,
      expires_on: String(Math.floor(Date.now() / 1000) + 3600),
      token_type: 'Bearer',
    })
  },
})
afterAll(() => void identityEndpoint.stop(true))
const azureEnvironment = {
  ARM_CLIENT_ID: 'job-identity',
  IDENTITY_ENDPOINT: `http://127.0.0.1:${identityEndpoint.port}/msi/token`,
  IDENTITY_HEADER: 'identity-header',
}

test('the token bridge answers OpenTofu like the instance metadata service, from the identity endpoint of Container Apps', async () => {
  const bridge = startTokenBridge(azureEnvironment)
  const answer = await (
    await fetch(`http://127.0.0.1:${bridge.port}/metadata/identity/oauth2/token?resource=https://management.azure.com/`)
  ).json()
  bridge.stop(true)
  expect(answer.access_token).toBe('token-for-https://management.azure.com/-job-identity')
  expect(Number(answer.expires_in)).toBeGreaterThan(3500)
})

test('on Azure the job reaches the state and the provider with its managed identity through the token bridge', async () => {
  const { runs, upgrade } = upgradeWith({
    cloud: 'azure',
    environment: {
      ...azureEnvironment,
      SPYRIA_STATE_BACKEND: JSON.stringify({ storage_account_name: 'a', use_azuread_auth: 'true' }),
    },
  })
  await upgrade
  const firstRun = runs[0]
  const msiEndpoint = firstRun?.environment.ARM_MSI_ENDPOINT ?? ''
  expect(msiEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/metadata\/identity\/oauth2\/token$/)
  expect(
    JSON.parse(readFileSync(join(firstRun?.folder ?? '', 'state.tf.json'), 'utf8')).terraform.backend.azurerm,
  ).toEqual({
    storage_account_name: 'a',
    use_azuread_auth: true,
    use_msi: true,
    client_id: 'job-identity',
    msi_endpoint: msiEndpoint,
  })
  expect(
    await fetch(msiEndpoint).then(
      () => 'answered',
      () => 'closed',
    ),
  ).toBe('closed')
})
