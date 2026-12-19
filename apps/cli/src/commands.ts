import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  composeFileOf,
  environmentFileOf,
  installMachineOf,
  operatorCommandOf,
  readCompose,
  runCompose,
  shellEnvironmentOf,
  spawnCompose,
} from './compose.ts'
import { type Environment, parseEnvironment, serializeEnvironment, updaterSettingsOf } from './environment.ts'
import type { Flags } from './flags.ts'
import {
  backupNameOf,
  backupsToRemoveOf,
  certificateExpiryProblemOf,
  credentialProblemsOf,
  diskProblemOf,
  environmentFileModeProblemOf,
  lastCertificateErrorIn,
  productionProblemsIn,
  publishedPortProblemsOf,
  serviceProblemsOf,
  serviceStatesOf,
} from './health.ts'
import type { OperatorSettings } from './operator-api.ts'
import { latestVersion, releaseFileUrlOf, releaseNotesUrlOf } from './release.ts'
import {
  type AssetDownload,
  cosignCheckOf,
  downloadFrom,
  isCosignInstalled,
  releaseAssetsOf,
  type SignatureCheck,
} from './release-assets.ts'
import { say } from './terminal.ts'
import { type Release, type ReleaseFiles, type UpgradeMachine, upgradeWith } from './upgrade-steps.ts'
import { assertServesSeveralOrganizations, workspaceLinkKeyOf } from './workspace-link.ts'

const backupDatabases = ['spyria', 'bifrost'] as const
const databaseOwners: Record<(typeof backupDatabases)[number], string> = { spyria: 'spyria', bifrost: 'bifrost' }
const defaultBackupsKept = 7
const healthWaitMilliseconds = 180_000
const servicesOfOptionalProfiles = [
  { profile: 'cloudflare', service: 'cloudflared' },
  { profile: 'direct', service: 'caddy' },
]

const readableTextOf = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}
const isSpyriaEnvironmentFile = (folder: string) =>
  Boolean(parseEnvironment(readableTextOf(environmentFileOf(folder))).SPYRIA_DEPLOYMENT)
const isSpyriaComposeFile = (folder: string) => readableTextOf(composeFileOf(folder)).includes('SPYRIA_DEPLOYMENT}')

const isSpyriaInstall = (folder: string) =>
  existsSync(environmentFileOf(folder)) &&
  existsSync(composeFileOf(folder)) &&
  isSpyriaEnvironmentFile(folder) &&
  isSpyriaComposeFile(folder)

export const installIn = (folder: string) => {
  if (!isSpyriaInstall(folder)) throw new Error(`No Spyria install in ${folder}: run spyria setup, or pass --folder`)
  return folder
}

export const assertNoOtherProjectIn = (folder: string) => {
  const others = [
    ...(existsSync(environmentFileOf(folder)) && !isSpyriaEnvironmentFile(folder) ? ['.env'] : []),
    ...(existsSync(composeFileOf(folder)) && !isSpyriaComposeFile(folder) ? ['compose.yml'] : []),
  ]
  if (others.length > 0)
    throw new Error(
      `The ${others.join(' and ')} in ${folder} ${others.length === 1 ? 'is' : 'are'} not Spyria's: choose another folder with --folder`,
    )
}

export const installFolderOf = (flags: Flags) => {
  const given = flags.values.folder
  if (given) return resolve(given.replace(/^~(?=$|\/)/, homedir()))
  if (isSpyriaInstall(process.cwd())) return process.cwd()
  return join(homedir(), 'spyria')
}

export const readEnvironment = (folder: string): Environment => {
  if (!existsSync(environmentFileOf(folder)) || !isSpyriaEnvironmentFile(folder))
    throw new Error(`No Spyria install in ${folder}: run spyria setup, or pass --folder`)
  return parseEnvironment(readFileSync(environmentFileOf(folder), 'utf8'))
}

export const writeEnvironment = (folder: string, environment: Environment) => {
  const previousText = existsSync(environmentFileOf(folder)) ? readFileSync(environmentFileOf(folder), 'utf8') : ''
  writeFileSync(environmentFileOf(folder), serializeEnvironment(environment, previousText), { mode: 0o600 })
  chmodSync(environmentFileOf(folder), 0o600)
}

const step = say.step
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const mustSucceed = (exitCode: number | null, what: string) => {
  if (exitCode !== 0) throw new Error(`${what} failed`)
}

export const profilesOf = (environment: Environment) => (environment.COMPOSE_PROFILES ?? '').split(',').filter(Boolean)
const hostnameOf = (environment: Environment) => URL.parse(environment.SPYRIA_APP_ORIGIN ?? '')?.hostname ?? ''

const answersHealthy = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(5000) }).then(
    (response) => response.ok,
    () => false,
  )

const certificateFailureOf = (environment: Environment, certificateError: string | undefined) =>
  [
    `Spyria runs, but ${environment.SPYRIA_APP_ORIGIN} does not answer over HTTPS: Caddy could not get its certificate${certificateError ? ` (${certificateError})` : ''}.`,
    `The usual causes: ${hostnameOf(environment)} does not point at an address that reaches this machine from the internet, or a firewall or the provider closes ports 80 and 443 to the internet.`,
    'Caddy keeps trying: once fixed, run spyria setup again, and see spyria compose logs caddy for more.',
  ].join(' ')

const waitForCertificate = async (
  folder: string,
  environment: Environment,
  waitMilliseconds = healthWaitMilliseconds,
) => {
  const url = `${environment.SPYRIA_APP_ORIGIN}/health`
  for (const deadline = Date.now() + waitMilliseconds; ; await Bun.sleep(2000)) {
    if (await answersHealthy(url)) return
    if (Date.now() > deadline)
      throw new Error(
        certificateFailureOf(
          environment,
          lastCertificateErrorIn(readCompose(folder, ['logs', '--no-log-prefix', '--tail', '300', 'caddy']).output),
        ),
      )
  }
}

const healthUrlOf = (environment: Environment) =>
  process.env.SPYRIA_HEALTH_URL || `http://127.0.0.1:${environment.SPYRIA_LOCAL_PORT || '3300'}/health`

const waitForHealth = async (environment: Environment) => {
  const url = healthUrlOf(environment)
  for (const deadline = Date.now() + healthWaitMilliseconds; ; await Bun.sleep(2000)) {
    const answer = await fetch(url, { signal: AbortSignal.timeout(5000) }).then(
      async (response) => ({ ok: response.ok, body: await response.text() }),
      () => undefined,
    )
    if (answer?.ok) return
    if (Date.now() > deadline) throw new Error(`Spyria did not answer ${url} in time: ${answer?.body ?? 'no answer'}`)
  }
}

const dockerOf = () => Bun.which('docker', { PATH: process.env.PATH ?? '' }) ?? 'docker'

const stopRuntimesOf = (deployment: string) => {
  const listed = Bun.spawnSync(
    [dockerOf(), 'ps', '-q', '--filter', 'label=spyria.managed=1', '--filter', `name=^${deployment}-rt-`],
    { env: shellEnvironmentOf(process.env), stdout: 'pipe', stderr: 'inherit' },
  )
  mustSucceed(listed.exitCode, 'Listing the runtimes of this machine')
  const runtimes = listed.stdout.toString().split('\n').filter(Boolean)
  if (runtimes.length > 0)
    mustSucceed(
      Bun.spawnSync([dockerOf(), 'stop', ...runtimes], {
        env: shellEnvironmentOf(process.env),
        stdout: 'ignore',
        stderr: 'inherit',
      }).exitCode,
      'Stopping the runtimes of this machine',
    )
  return runtimes.length
}

const hasContainer = (folder: string, profile: string, service: string) =>
  readCompose(folder, ['--profile', profile, 'ps', '--all', '--quiet', service]).output.trim() !== ''
const hasHostContainer = (folder: string) => hasContainer(folder, 'host', 'host')
const removeHostContainer = (folder: string) =>
  mustSucceed(runCompose(folder, ['--profile', 'host', 'rm', '--stop', '--force', 'host']), 'Removing the runtime host')

const removeVolume = (volume: string) => {
  const removed = Bun.spawnSync([dockerOf(), 'volume', 'rm', volume], {
    env: shellEnvironmentOf(process.env),
    stdout: 'ignore',
    stderr: 'pipe',
  })
  if (removed.exitCode === 0) return true
  if (removed.stderr.toString().includes('no such volume')) return false
  throw new Error(`Removing ${volume} failed: ${removed.stderr.toString().trim()}`)
}

const removeHostOfThisMachine = (folder: string, environment: Environment) => {
  if (!hasHostContainer(folder)) return
  step('Removing the runtime host of this machine and stopping its runtimes')
  removeHostContainer(folder)
  const stopped = stopRuntimesOf(environment.SPYRIA_DEPLOYMENT || 'spyria')
  say.line(
    [
      `The runtime host of this machine is removed and its ${stopped} runtime${stopped === 1 ? ' is' : 's are'} stopped, their files kept.`,
      'Remove it in Workspace settings > Runtimes too, which revokes its token; the Machines guide shows how to delete its runtimes and their files.',
    ].join(' '),
  )
}

const dataVolumeNamesOf = (deployment: string) =>
  ['postgres-data', 'zero-data', 'gateway-data'].map((volume) => `${deployment}-${volume}`)

export const dataVolumesOnThisMachineOf = (deployment: string) => {
  if (Bun.which('docker', { PATH: process.env.PATH ?? '' }) === null) return []
  const listed = Bun.spawnSync([dockerOf(), 'volume', 'ls', '-q', '--filter', `name=${deployment}-`], {
    env: shellEnvironmentOf(process.env),
    stdout: 'pipe',
    stderr: 'ignore',
  })
  if (listed.exitCode !== 0)
    throw new Error(
      'Docker does not answer, so setup cannot tell whether this machine holds the data of an earlier deployment: start Docker and run setup again',
    )
  const volumes = new Set(listed.stdout.toString().split('\n'))
  return dataVolumeNamesOf(deployment).filter((volume) => volumes.has(volume))
}

export const forgetEarlierHostPairing = (folder: string, environment: Environment) => {
  if (Bun.which('docker', { PATH: process.env.PATH ?? '' }) === null) return
  if (hasHostContainer(folder)) removeHostContainer(folder)
  if (removeVolume(`${environment.SPYRIA_DEPLOYMENT || 'spyria'}-host`))
    step('Forgot the pairing of the runtime host this machine ran before, so it pairs with the new code')
}

const removeServicesOfInactiveProfiles = (folder: string, profiles: string[]) => {
  for (const { profile, service } of servicesOfOptionalProfiles)
    if (!profiles.includes(profile) && hasContainer(folder, profile, service)) {
      step(`Removing ${service}, which this deployment no longer uses`)
      mustSucceed(runCompose(folder, ['--profile', profile, 'rm', '--stop', '--force', service]), `Removing ${service}`)
    }
}

const startMilliseconds = 15 * 60_000

const pullImages = (folder: string) => runCompose(folder, ['pull', '--quiet'])

const removeUnusedServices = (folder: string, environment: Environment) => {
  const profiles = profilesOf(environment)
  if (!profiles.includes('host')) removeHostOfThisMachine(folder, environment)
  removeServicesOfInactiveProfiles(folder, profiles)
}

const startContainers = (folder: string) => {
  step('Starting Spyria')
  return runCompose(folder, ['up', '-d', '--remove-orphans'], undefined, startMilliseconds)
}

const bringUp = async (folder: string, environment: Environment) => {
  removeUnusedServices(folder, environment)
  mustSucceed(startContainers(folder), 'Starting Spyria')
  await waitForHealth(environment)
}

const showLogOf = (folder: string, service: string) => {
  step(`The last lines of the ${service} log:`)
  runCompose(folder, ['logs', '--no-log-prefix', '--tail', '200', service])
}

const bringUpShowingWhyNot = async (folder: string, environment: Environment) => {
  removeUnusedServices(folder, environment)
  if (startContainers(folder) !== 0) {
    showLogOf(folder, 'migrate')
    throw new Error(
      "its database migration or one of its services failed; the upgrade's output shows the migration log",
    )
  }
  try {
    await waitForHealth(environment)
  } catch (error) {
    step(messageOf(error))
    showLogOf(folder, 'server')
    throw new Error("its server did not answer in time; the upgrade's output shows the server log")
  }
}

const awaitCertificate = async (
  folder: string,
  environment: Environment,
  waitMilliseconds = healthWaitMilliseconds,
) => {
  if (profilesOf(environment).includes('direct')) {
    step(`Waiting for the certificate of ${hostnameOf(environment)}`)
    await waitForCertificate(folder, environment, waitMilliseconds)
  }
  say.success('Spyria answers')
}

export const startStack = async (folder: string, environment: Environment) => {
  step('Pulling the images')
  mustSucceed(pullImages(folder), 'Pulling the images')
  await bringUp(folder, environment)
  await awaitCertificate(folder, environment)
}

const liveContainerStates = ['running', 'restarting', 'paused']

const stopEverythingButPostgres = (folder: string) => {
  const listed = readCompose(folder, [
    'ps',
    '--format',
    'json',
    ...liveContainerStates.flatMap((state) => ['--status', state]),
  ])
  if (listed.exitCode !== 0) {
    process.stderr.write(listed.errors)
    throw new Error('Listing the services of Spyria failed')
  }
  const containers = serviceStatesOf(listed.output)
    .filter((container) => container.Service !== 'postgres')
    .map((container) => container.Name)
  if (containers.length > 0)
    mustSucceed(
      Bun.spawnSync([dockerOf(), 'stop', ...containers], {
        env: shellEnvironmentOf(process.env),
        stdout: 'ignore',
        stderr: 'inherit',
      }).exitCode,
      'Stopping the services of Spyria',
    )
}

const keptBackupsOf = (flags: Flags) => {
  const keep = Number(flags.values.keep ?? defaultBackupsKept)
  if (!Number.isInteger(keep) || keep < 1) throw new Error('--keep takes a whole number of backups, at least 1')
  return keep
}

const dumpDatabase = async (folder: string, database: (typeof backupDatabases)[number], now: Date) => {
  const backupsFolder = join(folder, 'backups')
  mkdirSync(backupsFolder, { recursive: true, mode: 0o700 })
  chmodSync(backupsFolder, 0o700)
  const path = join(backupsFolder, backupNameOf(database, now))
  writeFileSync(path, '', { mode: 0o600 })
  const exitCode = await spawnCompose(
    folder,
    ['exec', '-T', 'postgres', 'pg_dump', '-U', 'spyria', '-d', database, '-Fc'],
    { stdout: Bun.file(path) },
  )
  chmodSync(path, 0o600)
  if (exitCode !== 0) {
    rmSync(path, { force: true })
    throw new Error(`Backing up the ${database} database failed`)
  }
  return path
}

export const assertPostgresRuns = (folder: string, thenWhat: string) => {
  if (runCompose(folder, ['exec', '-T', 'postgres', 'pg_isready', '-U', 'spyria']) !== 0)
    throw new Error(`Postgres is not running: start it with spyria compose up -d postgres, then ${thenWhat}`)
}

const databaseExists = (folder: string, database: string) => {
  const answer = readCompose(folder, [
    ...['exec', '-T', 'postgres', 'psql', '-U', 'spyria', '-d', 'postgres', '-tAc'],
    `select 1 from pg_database where datname = '${database}'`,
  ])
  if (answer.exitCode !== 0)
    throw new Error(`Postgres did not say whether the ${database} database exists: nothing was changed`)
  return answer.output.trim() === '1'
}

export const backup = async (folder: string, flags: Flags) => {
  const keep = keptBackupsOf(flags)
  const now = new Date()
  const written: string[] = []
  for (const database of backupDatabases) written.push(await dumpDatabase(folder, database, now))
  const backupsFolder = join(folder, 'backups')
  for (const file of backupsToRemoveOf(readdirSync(backupsFolder), keep)) rmSync(join(backupsFolder, file))
  for (const path of written) say.success(`Backed up to ${path}`)
  return written
}

const psqlCommandOf = (sql: string) => [
  'exec',
  '-T',
  'postgres',
  'psql',
  '-U',
  'spyria',
  '-d',
  'postgres',
  '-v',
  'ON_ERROR_STOP=1',
  '-c',
  sql,
]

const confirmsInTerminal = (question: string) =>
  process.stdin.isTTY === true && /^y(es)?$/i.test(prompt(`${question} [y/N]`)?.trim() ?? '')

export const restore = async (
  folder: string,
  flags: Flags,
  { confirms = confirmsInTerminal }: { confirms?: (question: string) => boolean } = {},
) => {
  const [, file] = flags.positionals
  if (!file) throw new Error('Usage: spyria restore <backups/spyria-….dump>')
  const path = resolve(folder, file)
  const database = backupDatabases.find((candidate) => path.split('/').at(-1)?.startsWith(`${candidate}-`))
  if (!database || !existsSync(path)) throw new Error(`${file} is not a backup of spyria or bifrost`)
  const environment = readEnvironment(folder)
  const profiles = profilesOf(environment)
  assertPostgresRuns(folder, 'restore again')
  step(`Reading ${file} whole before changing anything`)
  const readable = await spawnCompose(folder, ['exec', '-T', 'postgres', 'pg_restore', '--file=/dev/null'], {
    stdin: Bun.file(path),
  })
  if (readable !== 0) throw new Error(`${file} is not a complete backup made by spyria backup: nothing was changed`)
  if (
    !flags.switches.has('yes') &&
    !confirms(`Replace the ${database} database with ${file}? What changed since that backup is lost`)
  )
    throw new Error('Nothing was restored: answer y, or pass --yes to restore without the question')
  if (databaseExists(folder, database)) {
    step(`Backing up the ${database} database as it is now`)
    step(`Backed up to ${await dumpDatabase(folder, database, new Date())}`)
  } else step(`The ${database} database does not exist, so there is nothing to back up first`)
  stopDatabaseUsers(folder, profiles)
  await replaceDatabase(folder, environment, database, path)
  mustSucceed(runCompose(folder, ['up', '-d']), 'Starting Spyria')
  await waitForHealth(environment)
  say.success(`Restored ${file}`)
}

const stopDatabaseUsers = (folder: string, profiles: string[]) => {
  step('Stopping the server, zero-cache, the gateway and the host')
  mustSucceed(
    runCompose(folder, ['stop', 'server', 'zero-cache', 'gateway', ...(profiles.includes('host') ? ['host'] : [])]),
    'Stopping',
  )
}

const replaceDatabase = async (
  folder: string,
  environment: Environment,
  database: (typeof backupDatabases)[number],
  path: string,
) => {
  const file = path.split('/').at(-1)
  step(`Replacing the ${database} database with ${file}`)
  mustSucceed(
    runCompose(
      folder,
      psqlCommandOf(
        `select pg_drop_replication_slot(slot_name) from pg_replication_slots where database = '${database}'`,
      ),
    ),
    'Dropping its replication slots',
  )
  mustSucceed(
    runCompose(folder, ['exec', '-T', 'postgres', 'dropdb', '-U', 'spyria', '--force', '--if-exists', database]),
    `Dropping ${database}`,
  )
  mustSucceed(
    runCompose(folder, [
      ...['exec', '-T', 'postgres', 'createdb', '-U', 'spyria', '-O', databaseOwners[database]],
      ...['-T', 'template0', '-E', 'UTF8', database],
    ]),
    `Creating ${database}`,
  )
  const exitCode = await spawnCompose(
    folder,
    ['exec', '-T', 'postgres', 'pg_restore', '-U', 'spyria', '-d', database, '--exit-on-error'],
    { stdin: Bun.file(path) },
  )
  mustSucceed(exitCode, `Restoring ${file}`)
  if (database === 'spyria') {
    step("Dropping zero-cache's replica, which it rebuilds from the restored database")
    mustSucceed(runCompose(folder, ['rm', '-f', 'zero-cache']), 'Removing zero-cache')
    removeVolume(`${environment.SPYRIA_DEPLOYMENT}-zero-data`)
  }
}

export type { ReleaseFiles }

const releaseFileOf = async (
  version: string,
  path: string,
  fileUrlOf: typeof releaseFileUrlOf,
  { optional = false }: { optional?: boolean } = {},
) => {
  const response = await fetch(fileUrlOf(version, path))
  if (response.ok) return response.text()
  if (optional && response.status === 404) return undefined
  throw new Error(`Version ${version} has no ${path} (${response.status})`)
}

const unverifiedReleaseFilesOf = async (version: string, fileUrlOf: typeof releaseFileUrlOf) => {
  const [compose = '', bifrost = '', caddyfile] = await Promise.all([
    releaseFileOf(version, 'deploy/compose.prod.yml', fileUrlOf),
    releaseFileOf(version, 'deploy/bifrost.json', fileUrlOf),
    releaseFileOf(version, 'deploy/Caddyfile', fileUrlOf, { optional: true }),
  ])
  return { compose, bifrost, caddyfile }
}

export const releaseFileAssets = {
  compose: 'spyria-compose.yml',
  bifrost: 'spyria-bifrost.json',
  caddyfile: 'spyria-Caddyfile',
} as const

export type ReleaseFileSources = {
  download?: (version: string) => AssetDownload
  verify?: (version: string) => SignatureCheck
  hasCosign?: () => boolean
  warn?: (message: string) => void
  fileUrlOf?: typeof releaseFileUrlOf
}

export const releaseFilesOf = async (
  version: string,
  {
    download = downloadFrom,
    verify = cosignCheckOf,
    hasCosign = isCosignInstalled,
    warn = say.warn,
    fileUrlOf = releaseFileUrlOf,
  }: ReleaseFileSources = {},
): Promise<ReleaseFiles> => {
  const isSignatureChecked = hasCosign()
  if (!isSignatureChecked)
    warn(
      `cosign is missing, so the signature of the release files of Spyria ${version} is not checked, only their checksums`,
    )
  const assets = await releaseAssetsOf(version, {
    download: download(version),
    verify: verify(version),
    isSignatureChecked,
  })
  if (!assets.isListed(releaseFileAssets.compose)) {
    warn(
      `Spyria ${version} was published without its release files as assets, so they come from GitHub at v${version}, which nothing verifies`,
    )
    return unverifiedReleaseFilesOf(version, fileUrlOf)
  }
  const textOf = async (name: string) => new TextDecoder().decode(await assets.verified(name))
  const [compose, bifrost, caddyfile] = await Promise.all([
    textOf(releaseFileAssets.compose),
    textOf(releaseFileAssets.bifrost),
    textOf(releaseFileAssets.caddyfile),
  ])
  return { compose, bifrost, caddyfile }
}

export const writeReleaseFiles = (folder: string, { compose, bifrost, caddyfile }: ReleaseFiles) => {
  writeFileSync(composeFileOf(folder), compose)
  writeFileSync(join(folder, 'bifrost.json'), bifrost)
  if (caddyfile !== undefined) writeFileSync(join(folder, 'Caddyfile'), caddyfile)
}

export const readReleaseFilesIn = (folder: string): ReleaseFiles => ({
  compose: readFileSync(composeFileOf(folder), 'utf8'),
  bifrost: readFileSync(join(folder, 'bifrost.json'), 'utf8'),
  caddyfile: existsSync(join(folder, 'Caddyfile')) ? readFileSync(join(folder, 'Caddyfile'), 'utf8') : undefined,
})

export type UpgradeStatus = {
  state: 'running' | 'succeeded' | 'failed'
  from: string
  to: string
  message?: string
  at: string
}

const statusReporterOf =
  (statusFile: string | undefined, versions: { from: string; to: string }) =>
  (state: UpgradeStatus['state'], message?: string) => {
    if (!statusFile) return
    const status: UpgradeStatus = { state, ...versions, ...(message && { message }), at: new Date().toISOString() }
    writeFileSync(statusFile, JSON.stringify(status))
  }

const pullImagesOfRelease = (folder: string, { environment, files }: Release) => {
  const staged = mkdtempSync(join(folder, '.release-'))
  try {
    writeReleaseFiles(staged, files)
    writeEnvironment(staged, environment)
    return runCompose(staged, ['--project-directory', folder, 'pull', '--quiet'])
  } finally {
    rmSync(staged, { recursive: true, force: true })
  }
}

const composeMachineOf = (folder: string, flags: Flags): UpgradeMachine => ({
  writeRelease: ({ environment, files }) => {
    writeReleaseFiles(folder, files)
    writeEnvironment(folder, environment)
  },
  pull: (release) => mustSucceed(pullImagesOfRelease(folder, release), 'docker compose pull'),
  stopAllButPostgres: () => stopEverythingButPostgres(folder),
  backup: () => backup(folder, flags),
  restore: async (environment, backups) => {
    step(`Restoring the databases of Spyria ${environment.SPYRIA_VERSION} as they were before the upgrade`)
    mustSucceed(runCompose(folder, ['up', '-d', 'postgres']), 'Starting Postgres')
    for (const [index, database] of backupDatabases.entries()) {
      const path = backups[index]
      if (path) await replaceDatabase(folder, environment, database, path)
    }
  },
  start: (environment) => bringUpShowingWhyNot(folder, environment),
})

export const upgrade = async (
  folder: string,
  flags: Flags,
  {
    sources = {},
    releaseFilesFolder = process.env.SPYRIA_RELEASE_FILES,
    statusFile = process.env.SPYRIA_UPGRADE_STATUS,
    certificateWaitMilliseconds = healthWaitMilliseconds,
  }: {
    sources?: ReleaseFileSources
    releaseFilesFolder?: string
    statusFile?: string
    certificateWaitMilliseconds?: number
  } = {},
) => {
  const environment = readEnvironment(folder)
  const version = flags.positionals[1] ?? (await latestVersion())
  const report = statusReporterOf(statusFile, { from: environment.SPYRIA_VERSION ?? '', to: version })
  report('running')
  try {
    step(`Upgrading from ${environment.SPYRIA_VERSION} to ${version}`)
    const files = releaseFilesFolder ? readReleaseFilesIn(releaseFilesFolder) : await releaseFilesOf(version, sources)
    const settings = { ...environment, ...updaterSettingsOf(environment, installMachineOf(folder)) }
    await upgradeWith(
      composeMachineOf(folder, flags),
      { environment: settings, files: readReleaseFilesIn(folder) },
      { environment: { ...settings, SPYRIA_VERSION: version }, files },
    )
  } catch (error) {
    report('failed', messageOf(error))
    throw error
  }
  report('succeeded')
  await awaitCertificate(folder, readEnvironment(folder), certificateWaitMilliseconds).catch((error: Error) =>
    say.warn(`Spyria ${version} runs, but its address does not answer over HTTPS yet: ${error.message}`),
  )
  say.blank()
  say.success(`Spyria ${version} runs. What changed: ${releaseNotesUrlOf(version)}`)
  return version
}

const readCaddyCertificate = (folder: string, hostname: string) =>
  readCompose(folder, ['exec', '-T', 'caddy', 'sh', '-c', 'cat /data/caddy/certificates/*/"$0"/"$0".crt', hostname])
    .output

export const doctor = (folder: string) => {
  const environment = readEnvironment(folder)
  const problems = credentialProblemsOf(environment)
  const modeProblem = environmentFileModeProblemOf(statSync(environmentFileOf(folder)).mode)
  if (modeProblem) problems.push(modeProblem)
  const docker = Bun.which('docker', { PATH: process.env.PATH ?? '' })
  if (docker === null || Bun.spawnSync([docker, 'info'], { stdout: 'ignore', stderr: 'ignore' }).exitCode !== 0)
    problems.push('Docker does not answer: start Docker')
  else {
    const profiles = profilesOf(environment)
    const states = serviceStatesOf(readCompose(folder, ['ps', '--all', '--format', 'json']).output)
    problems.push(...serviceProblemsOf(states, profiles), ...publishedPortProblemsOf(states))
    if (profiles.includes('direct')) {
      const certificateProblem = certificateExpiryProblemOf(
        readCaddyCertificate(folder, hostnameOf(environment)),
        hostnameOf(environment),
        new Date(),
      )
      if (certificateProblem) problems.push(certificateProblem)
    }
    problems.push(...productionProblemsIn(readCompose(folder, ['logs', '--tail', '200', 'server']).output))
    const images = readCompose(folder, ['images', '--format', 'json']).output.trim()
    if (images)
      step(
        `Images: ${(JSON.parse(images) as { Repository: string; Tag: string }[]).map(({ Repository, Tag }) => `${Repository}:${Tag}`).join(', ')}`,
      )
  }
  const { bavail, bsize } = statfsSync(folder)
  const diskProblem = diskProblemOf((bavail * bsize) / 1024)
  if (diskProblem) problems.push(diskProblem)
  step(`Version ${environment.SPYRIA_VERSION}, address ${environment.SPYRIA_APP_ORIGIN}`)
  say.blank()
  for (const problem of problems) say.problem(problem)
  if (problems.length === 0) say.success('Spyria looks healthy')
  return problems.length === 0
}

const runOperator = (folder: string, operatorArguments: string[]) =>
  mustSucceed(runCompose(folder, operatorCommandOf(operatorArguments)), `spyria ${operatorArguments[0]}`)

export const printSetupLink = (folder: string) => runOperator(folder, ['setup-link'])

export const operatorSettingsIn = (folder: string, { forNewWorkspace = false } = {}): OperatorSettings => {
  const { SPYRIA_APP_ORIGIN = '', SPYRIA_TOKEN_SECRET = '', SPYRIA_ORGANIZATIONS } = readEnvironment(folder)
  if (forNewWorkspace) assertServesSeveralOrganizations(SPYRIA_ORGANIZATIONS, 'spyria setup')
  if (!SPYRIA_APP_ORIGIN || !SPYRIA_TOKEN_SECRET)
    throw new Error(`${environmentFileOf(folder)} has no SPYRIA_APP_ORIGIN or SPYRIA_TOKEN_SECRET: run spyria setup`)
  return { origin: SPYRIA_APP_ORIGIN, key: workspaceLinkKeyOf(SPYRIA_TOKEN_SECRET) }
}
