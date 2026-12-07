import { timingSafeEqual } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readEnvironment, type UpgradeStatus } from './commands.ts'
import { isNewerVersion, isPublishedRelease, isStableVersion, releaseSignerOf } from './release.ts'

export type CommandResult = { exitCode: number; output: string; errors: string }
export type RunCommand = (command: string[]) => Promise<CommandResult>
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

const runCommand: RunCommand = async (command) => {
  const spawned = Bun.spawn(command, { stdout: 'pipe', stderr: 'pipe' })
  const [output, errors, exitCode] = await Promise.all([
    new Response(spawned.stdout).text(),
    new Response(spawned.stderr).text(),
    spawned.exited,
  ])
  return { exitCode, output, errors }
}
const dockerSocket = '/var/run/docker.sock'
const upgradeContainerOf = (deployment: string) => `${deployment}-upgrade`
const stateVolumeOf = (deployment: string) => `${deployment}-updater-state`
const statusFileOf = (stateFolder: string) => join(stateFolder, 'status.json')
const mustSucceed = (result: CommandResult, what: string) => {
  if (result.exitCode !== 0) throw new Error(`${what} failed: ${result.errors.trim().split('\n').at(-1) ?? ''}`)
  return result.output
}

const writeStatus = (settings: UpdaterSettings, status: UpgradeStatus) => {
  const statusFile = statusFileOf(settings.stateFolder)
  writeFileSync(`${statusFile}.new`, JSON.stringify(status))
  renameSync(`${statusFile}.new`, statusFile)
}

const storedStatusOf = (settings: UpdaterSettings) => {
  try {
    return JSON.parse(readFileSync(statusFileOf(settings.stateFolder), 'utf8')) as UpgradeStatus
  } catch {
    return null
  }
}

const isRunning = async (run: RunCommand, container: string) => {
  const running = await run(['docker', 'inspect', '-f', '{{.State.Running}}', container])
  return running.exitCode === 0 && running.output.trim() === 'true'
}

const installedVersionOf = (settings: UpdaterSettings) => {
  try {
    return readEnvironment(settings.folder).SPYRIA_VERSION ?? ''
  } catch {
    return undefined
  }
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

type Dependencies = {
  run?: RunCommand
  isPublished?: (version: string) => Promise<boolean>
  now?: () => Date
}

export const createUpdater = (
  settings: UpdaterSettings,
  { run = runCommand, isPublished = isPublishedRelease, now = () => new Date() }: Dependencies = {},
) => {
  const container = upgradeContainerOf(settings.deployment)
  let startingVersion: string | null = null

  const status = async (): Promise<UpgradeStatus | null> => {
    const stored = storedStatusOf(settings)
    if (stored?.state !== 'running' || stored.to === startingVersion || (await isRunning(run, container))) return stored
    return {
      ...stored,
      state: 'failed',
      message: `The upgrade stopped before it finished: docker logs ${container} on this machine shows why`,
    }
  }

  const signedDigestOf = async (version: string) => {
    const repository = `${settings.images}/spyria-updater`
    mustSucceed(
      await run(['docker', 'pull', '--quiet', `${repository}:${version}`]),
      `Pulling ${repository}:${version}`,
    )
    const digests = mustSucceed(
      await run([
        'docker',
        'image',
        'inspect',
        '-f',
        '{{range .RepoDigests}}{{println .}}{{end}}',
        `${repository}:${version}`,
      ]),
      `Reading the digest of ${repository}:${version}`,
    )
    const pinned = digests.split('\n').find((line) => line.startsWith(`${repository}@sha256:`))
    if (!pinned) throw new Error(`${repository}:${version} has no digest from its registry`)
    const signer = releaseSignerOf(version)
    const verified = await run([
      'cosign',
      'verify',
      '--certificate-identity-regexp',
      signer.identity,
      '--certificate-oidc-issuer',
      signer.issuer,
      pinned,
    ])
    if (verified.exitCode !== 0) throw new Error(`${pinned} is not signed by the Publish workflow of Spyria ${version}`)
    return pinned
  }

  const runUpgrade = async (running: UpgradeStatus) => {
    try {
      const image = await signedDigestOf(running.to)
      if (await isRunning(run, container)) throw new Error(`${container} still runs an earlier upgrade`)
      await run(['docker', 'rm', '-f', container])
      mustSucceed(await run(upgradeCommandOf(settings, image, running.to)), 'Starting the upgrade')
      log('INFO', 'updater.upgrade_started', 'An upgrade of Spyria started', { 'spyria.version': running.to })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The upgrade did not start'
      writeStatus(settings, { ...running, state: 'failed', message, at: now().toISOString() })
      log('WARN', 'updater.upgrade_not_started', 'An upgrade of Spyria did not start', { 'spyria.version': running.to })
    } finally {
      startingVersion = null
    }
  }

  const refusalBeforeStart = async (version: string) => {
    if (storedStatusOf(settings)?.state === 'running' && (await isRunning(run, container)))
      return new UpgradeRefused('upgrade_running', 'An upgrade of Spyria is already running')
    if (!(await isPublished(version).catch(() => false)))
      return new UpgradeRefused('version_not_released', `${version} is not a published release of Spyria`)
    return undefined
  }

  const start = async (version: string) => {
    const current = installedVersionOf(settings)
    if (current === undefined)
      throw new UpgradeRefused(
        'not_an_install',
        `${settings.folder} holds no .env and compose.yml made by spyria setup`,
      )
    if (!isStableVersion(version)) throw new UpgradeRefused('version_not_stable', `${version} is not a release version`)
    if (!isNewerVersion(version, current))
      throw new UpgradeRefused('version_not_newer', `Spyria runs ${current}, which is not older than ${version}`)
    if (startingVersion !== null) throw new UpgradeRefused('upgrade_running', 'An upgrade of Spyria is already running')
    startingVersion = version
    const refusal = await refusalBeforeStart(version)
    if (refusal) {
      startingVersion = null
      throw refusal
    }
    const running: UpgradeStatus = { state: 'running', from: current, to: version, at: now().toISOString() }
    writeStatus(settings, running)
    return { started: runUpgrade(running) }
  }

  return { status, start, installedVersion: () => installedVersionOf(settings) }
}

const isAuthorized = (request: Request, token: string) => {
  const given = Buffer.from(request.headers.get('authorization') ?? '')
  const expected = Buffer.from(`Bearer ${token}`)
  return token !== '' && given.length === expected.length && timingSafeEqual(given, expected)
}

export const updaterFetch =
  (settings: UpdaterSettings, updater = createUpdater(settings)) =>
  async (request: Request) => {
    if (!isAuthorized(request, settings.token)) return Response.json({ error: 'unauthorized' }, { status: 401 })
    const { pathname } = new URL(request.url)
    if (request.method === 'GET' && pathname === '/status') {
      const version = updater.installedVersion()
      return Response.json({
        version: version ?? '',
        isAvailable: version !== undefined,
        upgrade: await updater.status(),
      })
    }
    if (request.method !== 'POST' || pathname !== '/upgrade')
      return Response.json({ error: 'not_found' }, { status: 404 })
    const body = (await request.json().catch(() => null)) as { version?: unknown } | null
    const version = typeof body?.version === 'string' ? body.version : ''
    try {
      await updater.start(version)
      return new Response(null, { status: 202 })
    } catch (error) {
      if (!(error instanceof UpgradeRefused)) throw error
      log('WARN', 'updater.upgrade_refused', 'An upgrade of Spyria was refused', {
        'spyria.version': version,
        'error.type': error.code,
      })
      return Response.json({ error: error.code, message: error.message }, { status: 409 })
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
    idleTimeout: 60,
    fetch: updaterFetch(settings),
  })
  log('INFO', 'updater.listening', `The updater of ${settings.deployment} listens`, { 'server.port': server.port })
  return server
}
