import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Cloud, withModuleSources } from './cloud.ts'
import { backendFileOf, type StateBackend, stateFileName } from './cloud-state.ts'
import {
  isNewerVersion,
  isPublishedRelease,
  isStableVersion,
  latestVersion,
  releaseFileUrlOf,
  repository,
} from './release.ts'

type Environment = Record<string, string | undefined>
type Dependencies = {
  environment?: Environment
  fetchText?: (url: string) => Promise<string>
  run?: (command: string[], folder: string, environment: Environment) => number
  isPublished?: (version: string) => Promise<boolean>
  latest?: () => Promise<string>
}

const log = (severity: 'INFO' | 'ERROR', event: string, body: string, attributes: object = {}) =>
  process.stdout.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), severity, body, 'event.name': event, ...attributes })}\n`,
  )

const fetchRelease = async (url: string) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  if (!response.ok) throw new Error(`Downloading ${url} failed (${response.status})`)
  return response.text()
}

const runTofu = (command: string[], folder: string, environment: Environment) =>
  Bun.spawnSync(command, { cwd: folder, env: environment, stdout: 'inherit', stderr: 'inherit' }).exitCode

export const archiveSourceOf = (version: string) => (module: string) =>
  `https://github.com/${repository}/archive/refs/tags/v${version}.tar.gz//spyria-${version}/deploy/tofu/modules/${module}`

export const jobBackendOf = (cloud: Cloud, backend: StateBackend, environment: Environment): StateBackend =>
  cloud === 'azure' ? { ...backend, use_msi: 'true', client_id: environment.ARM_CLIENT_ID ?? '' } : backend

export const cloudUpgrade = async (
  cloud: Cloud,
  requested: string | undefined,
  {
    environment = process.env,
    fetchText = fetchRelease,
    run = runTofu,
    isPublished = isPublishedRelease,
    latest = latestVersion,
  }: Dependencies = {},
) => {
  const current = environment.TF_VAR_spyria_version ?? ''
  const version = requested ?? (await latest())
  if (!isStableVersion(version) || !isNewerVersion(version, current))
    throw new Error(`Spyria runs ${current}: it upgrades only to a newer release, not ${version}`)
  if (!(await isPublished(version))) throw new Error(`${version} is not a published release of Spyria`)
  const backend = JSON.parse(environment.SPYRIA_STATE_BACKEND ?? '{}') as StateBackend
  if (Object.keys(backend).length === 0) throw new Error('SPYRIA_STATE_BACKEND names no state backend')
  log('INFO', 'cloud_upgrade.started', 'Upgrading Spyria in the cloud', { 'spyria.version': version })
  const folder = mkdtempSync(join(tmpdir(), 'spyria-upgrade-'))
  const example = await fetchText(releaseFileUrlOf(version, `deploy/tofu/examples/${cloud}/main.tf`))
  writeFileSync(join(folder, 'main.tf'), withModuleSources(example, archiveSourceOf(version)))
  writeFileSync(join(folder, stateFileName), backendFileOf(cloud, jobBackendOf(cloud, backend, environment)))
  const tofuEnvironment = {
    ...environment,
    TF_VAR_spyria_version: version,
    TF_IN_AUTOMATION: '1',
    TF_DATA_DIR: join(folder, '.terraform'),
  }
  for (const command of [
    ['tofu', 'init', '-input=false'],
    ['tofu', 'apply', '-input=false', '-auto-approve'],
  ])
    if (run(command, folder, tofuEnvironment) !== 0) {
      log('ERROR', 'cloud_upgrade.failed', `tofu ${command[1]} failed`, { 'spyria.version': version })
      throw new Error(`tofu ${command[1]} failed while upgrading to Spyria ${version}`)
    }
  log('INFO', 'cloud_upgrade.succeeded', 'Spyria was upgraded in the cloud', { 'spyria.version': version })
}
