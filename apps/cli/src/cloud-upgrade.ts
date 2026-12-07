import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type Cloud, withModuleSources } from './cloud.ts'
import { backendFileOf, type StateBackend, stateFileName } from './cloud-state.ts'
import { isNewerVersion, isPublishedRelease, isStableVersion, latestVersion } from './release.ts'
import {
  type AssetDownload,
  cosignCheckOf,
  downloadFrom,
  type SignatureCheck,
  verifiedAsset,
} from './release-assets.ts'

type Environment = Record<string, string | undefined>
type Dependencies = {
  environment?: Environment
  download?: (version: string) => AssetDownload
  verify?: (version: string) => SignatureCheck
  run?: (command: string[], folder: string, environment: Environment) => Promise<number>
  fetchWith?: typeof fetch
  isPublished?: (version: string) => Promise<boolean>
  latest?: () => Promise<string>
}

const log = (severity: 'INFO' | 'ERROR', event: string, body: string, attributes: object = {}) =>
  process.stdout.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), severity, body, 'event.name': event, ...attributes })}\n`,
  )

const bundleName = 'spyria-tofu.json'
const bundlePathPattern = /^(examples|modules)\/[A-Za-z0-9_./-]+$/

const writeBundle = (folder: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    if (!bundlePathPattern.test(path) || path.split('/').includes('..'))
      throw new Error(`The OpenTofu bundle holds a file outside its folders: ${path}`)
    mkdirSync(dirname(join(folder, 'tofu', path)), { recursive: true })
    writeFileSync(join(folder, 'tofu', path), content)
  }
}

const runTofu = (command: string[], folder: string, environment: Environment) =>
  Bun.spawn(command, { cwd: folder, env: environment, stdout: 'inherit', stderr: 'inherit' }).exited

export const startTokenBridge = (environment: Environment, fetchWith: typeof fetch = fetch) =>
  Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => {
      const query = new URLSearchParams({
        resource: new URL(request.url).searchParams.get('resource') ?? '',
        'api-version': '2019-08-01',
        ...(environment.ARM_CLIENT_ID && { client_id: environment.ARM_CLIENT_ID }),
      })
      const answer = await fetchWith(`${environment.IDENTITY_ENDPOINT}?${query}`, {
        headers: { 'x-identity-header': environment.IDENTITY_HEADER ?? '' },
      })
      if (!answer.ok) return new Response(await answer.text(), { status: answer.status })
      const token = (await answer.json()) as { expires_on?: string | number }
      const expiresOn = Number(token.expires_on ?? 0)
      return Response.json({
        ...token,
        expires_on: String(expiresOn),
        expires_in: String(Math.max(0, expiresOn - Math.floor(Date.now() / 1000))),
      })
    },
  })

export const jobBackendOf = (
  cloud: Cloud,
  backend: StateBackend,
  environment: Environment,
  msiEndpoint?: string,
): StateBackend =>
  cloud === 'azure'
    ? {
        ...backend,
        use_msi: 'true',
        client_id: environment.ARM_CLIENT_ID ?? '',
        ...(msiEndpoint && { msi_endpoint: msiEndpoint }),
      }
    : backend

export const cloudUpgrade = async (
  cloud: Cloud,
  requested: string | undefined,
  runningVersion: string | undefined,
  {
    environment = process.env,
    download = downloadFrom,
    verify = cosignCheckOf,
    run = runTofu,
    isPublished = isPublishedRelease,
    latest = latestVersion,
    fetchWith = fetch,
  }: Dependencies = {},
) => {
  const current = runningVersion ?? environment.TF_VAR_spyria_version ?? ''
  const version = requested ?? (await latest())
  if (!isStableVersion(version) || !isNewerVersion(version, current))
    throw new Error(`Spyria runs ${current}: it upgrades only to a newer release, not ${version}`)
  if (!(await isPublished(version))) throw new Error(`${version} is not a published release of Spyria`)
  const backend = JSON.parse(environment.SPYRIA_STATE_BACKEND ?? '{}') as StateBackend
  if (Object.keys(backend).length === 0) throw new Error('SPYRIA_STATE_BACKEND names no state backend')
  log('INFO', 'cloud_upgrade.started', 'Upgrading Spyria in the cloud', { 'spyria.version': version })
  const folder = mkdtempSync(join(tmpdir(), 'spyria-upgrade-'))
  const bundle = await verifiedAsset(version, bundleName, {
    download: download(version),
    verify: verify(version),
    isSignatureChecked: true,
  })
  const { files } = JSON.parse(new TextDecoder().decode(bundle)) as { files: Record<string, string> }
  const example = files[`examples/${cloud}/main.tf`]
  if (!example) throw new Error(`The OpenTofu bundle of Spyria ${version} has no root module for ${cloud}`)
  writeBundle(folder, files)
  const bridge =
    cloud === 'azure' && environment.IDENTITY_ENDPOINT ? startTokenBridge(environment, fetchWith) : undefined
  const msiEndpoint = bridge && `http://127.0.0.1:${bridge.port}/metadata/identity/oauth2/token`
  writeFileSync(
    join(folder, 'main.tf'),
    withModuleSources(example, (module) => `./tofu/modules/${module}`),
  )
  writeFileSync(
    join(folder, stateFileName),
    backendFileOf(cloud, jobBackendOf(cloud, backend, environment, msiEndpoint)),
  )
  const tofuEnvironment = {
    ...environment,
    TF_VAR_spyria_version: version,
    TF_IN_AUTOMATION: '1',
    TF_DATA_DIR: join(folder, '.terraform'),
    ...(msiEndpoint && { ARM_MSI_ENDPOINT: msiEndpoint }),
  }
  try {
    for (const command of [
      ['tofu', 'init', '-input=false'],
      ['tofu', 'apply', '-input=false', '-auto-approve'],
    ])
      if ((await run(command, folder, tofuEnvironment)) !== 0) {
        log('ERROR', 'cloud_upgrade.failed', `tofu ${command[1]} failed`, { 'spyria.version': version })
        throw new Error(`tofu ${command[1]} failed while upgrading to Spyria ${version}`)
      }
  } finally {
    bridge?.stop(true)
  }
  log('INFO', 'cloud_upgrade.succeeded', 'Spyria was upgraded in the cloud', { 'spyria.version': version })
}
