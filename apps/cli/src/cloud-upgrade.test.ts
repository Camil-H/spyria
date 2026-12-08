import { afterAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cloudUpgrade, startTokenBridge } from './cloud-upgrade.ts'

const example = `module "control_plane" {
  source         = "../../modules/aws/control-plane"
  spyria_version = var.spyria_version
}
`
const bundleOf = (files: Record<string, string>) => new TextEncoder().encode(JSON.stringify({ files }))
const defaultBundle = bundleOf({
  'examples/aws/main.tf': example,
  'examples/aws/.terraform.lock.hcl': 'provider "registry.opentofu.org/hashicorp/aws" {}',
  'examples/gcp/main.tf': example,
  'examples/azure/main.tf': example,
  'modules/aws/control-plane/main.tf': 'locals {}',
})
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
const releaseOf = (bundle: Uint8Array, listed = bundle) => {
  const downloaded: string[] = []
  const assets: Record<string, Uint8Array> = {
    'spyria-checksums.txt': new TextEncoder().encode(`${sha256(listed)}  spyria-tofu.json\n`),
    'spyria-checksums.txt.sigstore.json': new TextEncoder().encode('bundle'),
    'spyria-tofu.json': bundle,
  }
  return {
    downloaded,
    download: (version: string) => async (name: string) => {
      downloaded.push(`${version} ${name}`)
      return assets[name] ?? new Uint8Array()
    },
  }
}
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
  bundle = defaultBundle,
  signed = true,
  onRun = (_run: Run) => {},
} = {}) => {
  const runs: Run[] = []
  const release = releaseOf(bundle)
  const fetched = release.downloaded
  const upgrade = cloudUpgrade(cloud, requested ?? undefined, running, {
    environment: { TF_VAR_spyria_version: '1.3.0', ...environment },
    download: release.download,
    verify: () => async () => signed,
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

test('the upgrade job applies the root module, modules and provider lockfile of the signed OpenTofu bundle of the new release, on the state of the install', async () => {
  const { runs, fetched, upgrade } = upgradeWith()
  await upgrade
  expect(fetched).toEqual([
    '1.4.0 spyria-checksums.txt',
    '1.4.0 spyria-checksums.txt.sigstore.json',
    '1.4.0 spyria-tofu.json',
  ])
  expect(runs.map(({ command, environment }) => [command, environment.TF_VAR_spyria_version])).toEqual([
    ['tofu init -input=false', '1.4.0'],
    ['tofu apply -input=false -auto-approve', '1.4.0'],
  ])
  const folder = runs[0]?.folder ?? ''
  expect(readFileSync(join(folder, 'main.tf'), 'utf8')).toContain('source         = "./tofu/modules/aws/control-plane"')
  expect(readFileSync(join(folder, 'tofu/modules/aws/control-plane/main.tf'), 'utf8')).toBe('locals {}')
  expect(readFileSync(join(folder, '.terraform.lock.hcl'), 'utf8')).toBe(
    'provider "registry.opentofu.org/hashicorp/aws" {}',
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

test.each<[string, { signed?: boolean; bundle?: Uint8Array }, string]>([
  ['checksums not signed by the Publish workflow', { signed: false }, 'are not signed by its Publish workflow'],
  [
    'a bundle that does not match its checksum',
    { bundle: bundleOf({ 'examples/aws/main.tf': 'resource "evil" "x" {}' }) },
    'does not match its checksum',
  ],
])('the job refuses %p and runs no OpenTofu', async (_, options, reason) => {
  const release = releaseOf(options.bundle ?? defaultBundle, defaultBundle)
  const runs: string[] = []
  const upgrade = cloudUpgrade('aws', '1.4.0', undefined, {
    environment: { TF_VAR_spyria_version: '1.3.0', SPYRIA_STATE_BACKEND: backend },
    download: release.download,
    verify: () => async () => options.signed ?? true,
    run: async (command) => {
      runs.push(command.join(' '))
      return 0
    },
    isPublished: async () => true,
  })
  expect(await outcome(upgrade)).toContain(reason)
  expect(runs).toEqual([])
})

test('the job refuses a bundle with a file outside its folders before running OpenTofu', async () => {
  const { runs, upgrade } = upgradeWith({
    bundle: bundleOf({ 'examples/aws/main.tf': example, 'modules/../../escape.tf': 'x' }),
  })
  expect(await outcome(upgrade)).toBe('The OpenTofu bundle holds a file outside its folders: modules/../../escape.tf')
  expect(runs).toEqual([])
})
