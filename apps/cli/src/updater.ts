import { timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readEnvironment, type UpgradeStatus } from './commands.ts'
import { isNewerVersion, isPublishedRelease, isStableVersion, releaseSigner } from './release.ts'

export type CommandResult = { exitCode: number; output: string; errors: string }
export type RunCommand = (command: string[]) => CommandResult
export type UpdaterSettings = {
  folder: string
  token: string
  deployment: string
  images: string
  user: string
  dockerGroup: string
  stateFolder: string
}

export class UpgradeRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const log = (severity: 'INFO' | 'WARN', event: string, body: string, attributes: object = {}) =>
  process.stdout.write(
    `${JSON.stringify({ timestamp: new Date().toISOString(), severity, body, 'event.name': event, ...attributes })}\n`,
  )

const runCommand: RunCommand = (command) => {
  const result = Bun.spawnSync(command, { stdout: 'pipe', stderr: 'pipe' })
  return { exitCode: result.exitCode, output: result.stdout.toString(), errors: result.stderr.toString() }
}
const dockerSocket = '/var/run/docker.sock'
const upgradeContainerOf = (deployment: string) => `${deployment}-upgrade`
const stateVolumeOf = (deployment: string) => `${deployment}-updater-state`
const statusFileOf = (stateFolder: string) => join(stateFolder, 'status.json')
const mustSucceed = (result: CommandResult, what: string) => {
  if (result.exitCode !== 0) throw new Error(`${what} failed: ${result.errors.trim().split('\n').at(-1) ?? ''}`)
  return result.output
}

export const readUpgradeStatus = (settings: UpdaterSettings, run: RunCommand = runCommand): UpgradeStatus | null => {
  const statusFile = statusFileOf(settings.stateFolder)
  if (!existsSync(statusFile)) return null
  const status = JSON.parse(readFileSync(statusFile, 'utf8')) as UpgradeStatus
  if (status.state !== 'running') return status
  const container = upgradeContainerOf(settings.deployment)
  const running = run(['docker', 'inspect', '-f', '{{.State.Running}}', container])
  if (running.exitCode === 0 && running.output.trim() === 'true') return status
  return {
    ...status,
    state: 'failed',
    message: `The upgrade stopped before it finished: docker logs ${container} on this machine shows why`,
  }
}

const signedDigestOf = (settings: UpdaterSettings, version: string, run: RunCommand) => {
  const repository = `${settings.images}/spyria-updater`
  mustSucceed(run(['docker', 'pull', '--quiet', `${repository}:${version}`]), `Pulling ${repository}:${version}`)
  const digests = mustSucceed(
    run(['docker', 'image', 'inspect', '-f', '{{range .RepoDigests}}{{println .}}{{end}}', `${repository}:${version}`]),
    `Reading the digest of ${repository}:${version}`,
  )
  const pinned = digests
    .split('\n')
    .find((line) => /^.+@sha256:[a-f0-9]{64}$/.test(line) && line.startsWith(`${repository}@`))
  if (!pinned) throw new UpgradeRefused('image_not_pinned', `${repository}:${version} has no digest from its registry`)
  const verified = run([
    'cosign',
    'verify',
    '--certificate-identity-regexp',
    releaseSigner.identity,
    '--certificate-oidc-issuer',
    releaseSigner.issuer,
    pinned,
  ])
  if (verified.exitCode !== 0)
    throw new UpgradeRefused('signature_not_verified', `${pinned} is not signed by the Publish workflow of Spyria`)
  return pinned
}

export const upgradeCommandOf = (settings: UpdaterSettings, image: string, version: string) => [
  'docker',
  'run',
  '-d',
  '--name',
  upgradeContainerOf(settings.deployment),
  '--user',
  settings.user,
  '--group-add',
  settings.dockerGroup,
  '--network',
  `${settings.deployment}-network`,
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--read-only',
  '--tmpfs',
  '/tmp',
  '-v',
  `${dockerSocket}:${dockerSocket}`,
  '-v',
  `${settings.folder}:${settings.folder}`,
  '-v',
  `${stateVolumeOf(settings.deployment)}:/state`,
  '-e',
  'SPYRIA_UPGRADE_STATUS=/state/status.json',
  '-e',
  'SPYRIA_HEALTH_URL=http://server:3000/health',
  '-e',
  'SPYRIA_RELEASE_FILES=/release',
  image,
  'upgrade',
  version,
  '--folder',
  settings.folder,
]

export const startUpgrade = async (
  settings: UpdaterSettings,
  version: string,
  {
    run = runCommand,
    isPublished = isPublishedRelease,
    now = () => new Date(),
  }: { run?: RunCommand; isPublished?: (version: string) => Promise<boolean>; now?: () => Date } = {},
) => {
  const current = readEnvironment(settings.folder).SPYRIA_VERSION ?? ''
  if (!isStableVersion(version)) throw new UpgradeRefused('version_not_stable', `${version} is not a release version`)
  if (!isNewerVersion(version, current))
    throw new UpgradeRefused('version_not_newer', `Spyria runs ${current}, which is not older than ${version}`)
  if (readUpgradeStatus(settings, run)?.state === 'running')
    throw new UpgradeRefused('upgrade_running', 'An upgrade of Spyria is already running')
  if (!(await isPublished(version)))
    throw new UpgradeRefused('version_not_released', `${version} is not a published release of Spyria`)
  const image = signedDigestOf(settings, version, run)
  const running: UpgradeStatus = { state: 'running', from: current, to: version, at: now().toISOString() }
  writeFileSync(statusFileOf(settings.stateFolder), JSON.stringify(running))
  run(['docker', 'rm', '-f', upgradeContainerOf(settings.deployment)])
  const started = run(upgradeCommandOf(settings, image, version))
  if (started.exitCode !== 0) {
    writeFileSync(
      statusFileOf(settings.stateFolder),
      JSON.stringify({ ...running, state: 'failed', message: 'The upgrade could not start' }),
    )
    mustSucceed(started, 'Starting the upgrade')
  }
}

const isAuthorized = (request: Request, token: string) => {
  const given = Buffer.from(request.headers.get('authorization') ?? '')
  const expected = Buffer.from(`Bearer ${token}`)
  return token !== '' && given.length === expected.length && timingSafeEqual(given, expected)
}

export const updaterFetch =
  (settings: UpdaterSettings, dependencies: Parameters<typeof startUpgrade>[2] = {}) =>
  async (request: Request) => {
    if (!isAuthorized(request, settings.token)) return Response.json({ error: 'unauthorized' }, { status: 401 })
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && pathname === '/status')
      return Response.json({
        version: readEnvironment(settings.folder).SPYRIA_VERSION ?? '',
        upgrade: readUpgradeStatus(settings, dependencies.run),
      })
    if (request.method !== 'POST' || pathname !== '/upgrade')
      return Response.json({ error: 'not_found' }, { status: 404 })
    const body = (await request.json().catch(() => null)) as { version?: unknown } | null
    const version = typeof body?.version === 'string' ? body.version : ''
    try {
      await startUpgrade(settings, version, dependencies)
      log('INFO', 'updater.upgrade_started', 'An upgrade of Spyria started', { 'spyria.version': version })
      return new Response(null, { status: 202 })
    } catch (error) {
      log('WARN', 'updater.upgrade_refused', 'An upgrade of Spyria did not start', {
        'spyria.version': version,
        'error.type': error instanceof UpgradeRefused ? error.code : 'upgrade_not_started',
      })
      if (error instanceof UpgradeRefused)
        return Response.json({ error: error.code, message: error.message }, { status: 409 })
      return Response.json(
        { error: 'upgrade_not_started', message: error instanceof Error ? error.message : 'The upgrade did not start' },
        { status: 502 },
      )
    }
  }

const requiredSetting = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required to run the updater`)
  return value
}

export const serveUpdater = () => {
  const settings: UpdaterSettings = {
    folder: requiredSetting('SPYRIA_INSTALL_FOLDER'),
    token: requiredSetting('SPYRIA_UPDATER_TOKEN'),
    deployment: requiredSetting('SPYRIA_DEPLOYMENT'),
    images: requiredSetting('SPYRIA_IMAGES'),
    user: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    dockerGroup: process.env.SPYRIA_DOCKER_GROUP || '0',
    stateFolder: process.env.SPYRIA_UPDATER_STATE ?? '/state',
  }
  const server = Bun.serve({
    port: Number(process.env.PORT ?? 8080),
    hostname: '0.0.0.0',
    fetch: updaterFetch(settings),
  })
  log('INFO', 'updater.listening', `The updater of ${settings.deployment} listens`, { 'server.port': server.port })
  return server
}
