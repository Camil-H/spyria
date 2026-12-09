import './testing/plain-output.ts'
import { afterAll, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { doctor, releaseFilesOf, restore, upgrade } from './commands.ts'
import { parseEnvironment, serializeEnvironment, withSecrets } from './environment.ts'
import { parseFlags } from './flags.ts'
import { setup } from './setup.ts'

const root = mkdtempSync(join(tmpdir(), 'spyria-commands-'))
const deployment = `spyria-test-${crypto.randomUUID().slice(0, 8)}`
const install = join(root, 'install')
const fakeBin = join(root, 'bin')
const fakeDocker = join(root, 'docker')
mkdirSync(install)
mkdirSync(fakeBin)
mkdirSync(fakeDocker)
writeFileSync(
  join(fakeBin, 'docker'),
  `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DOCKER/calls"
case "$*" in
  *"up -d --remove-orphans"*)
    [ -f "$FAKE_DOCKER/up-fails" ] && { rm "$FAKE_DOCKER/up-fails"; exit 1; } ;;
  *"pull --quiet"*) [ -f "$FAKE_DOCKER/pull-fails" ] && exit 1 ;;
  *"ps --format json --status running --status restarting --status paused"*)
    [ -f "$FAKE_DOCKER/ps-fails" ] && { echo "unknown flag: --status" >&2; exit 1; }
    cat "$FAKE_DOCKER/live.json" 2>/dev/null ;;
  *"exec -T caddy"*) cat "$FAKE_DOCKER/certificate.pem" 2>/dev/null ;;
  *pg_dump*)
    cp "$FAKE_INSTALL/compose.yml" "$FAKE_DOCKER/compose-at-backup"
    cp "$FAKE_INSTALL/.env" "$FAKE_DOCKER/env-at-backup"
    printf 'dump' ;;
  *has-workspace*) cat "$FAKE_DOCKER/has-workspace" 2>/dev/null ;;
  *pg_database*)
    [ "$(cat "$FAKE_DOCKER/database-exists" 2>/dev/null)" = unknown ] && exit 2
    cat "$FAKE_DOCKER/database-exists" 2>/dev/null ;;
  *"ps --all --format json"*) cat "$FAKE_DOCKER/ps.json" ;;
  *"images --format json"*) printf '[]' ;;
  *"ps --all --quiet host"*) cat "$FAKE_DOCKER/host-container" 2>/dev/null ;;
  *"ps --all --quiet caddy"*) cat "$FAKE_DOCKER/caddy-container" 2>/dev/null ;;
  "volume ls "*)
    [ -f "$FAKE_DOCKER/daemon-down" ] && exit 1
    cat "$FAKE_DOCKER/volumes" 2>/dev/null ;;
  "volume rm "*) [ -f "$FAKE_DOCKER/volume-in-use" ] && { echo "Error response from daemon: volume is in use" >&2; exit 1; } ;;
  "ps -q --filter label=spyria.managed=1 --filter name=^${deployment}-rt-") cat "$FAKE_DOCKER/runtimes" 2>/dev/null ;;
esac
exit 0
`,
)
chmodSync(join(fakeBin, 'docker'), 0o755)

const health = Bun.serve({ port: 0, fetch: () => new Response('ok') })
const release = Bun.serve({
  port: 0,
  fetch: (request) => {
    const { pathname } = new URL(request.url)
    if (pathname === '/v0.1.0/deploy/compose.prod.yml') return new Response('compose from the tag')
    if (pathname === '/v0.1.0/deploy/bifrost.json') return new Response('{"release":"0.1.0"}')
    return new Response('not found', { status: 404 })
  },
})
const encoded = (text: string) => new TextEncoder().encode(text)
const sha256Of = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
const publishedOf = (assets: Record<string, Uint8Array>, checksummed = assets) => ({
  ...assets,
  'spyria-checksums.txt': encoded(
    Object.entries(checksummed)
      .map(([name, bytes]) => `${sha256Of(bytes)}  ${name}\n`)
      .join(''),
  ),
  'spyria-checksums.txt.sigstore.json': encoded('bundle'),
})
const releaseFiles = {
  'spyria-compose.yml': encoded('new compose'),
  'spyria-bifrost.json': encoded('{"release":"1.3.0"}'),
  'spyria-Caddyfile': encoded('new caddyfile'),
}
const published: Record<string, Record<string, Uint8Array>> = {
  '1.3.0': publishedOf(releaseFiles),
  '0.1.0': publishedOf({ 'spyria-linux-x64': encoded('binary') }),
  '1.4.0': publishedOf({ ...releaseFiles, 'spyria-compose.yml': encoded('tampered compose') }, releaseFiles),
}
const sourcesWarning = (warnings: string[]) => ({
  download: (version: string) => async (name: string) => {
    const asset = published[version]?.[name]
    if (!asset) throw new Error(`Downloading ${name} of Spyria ${version} failed (404)`)
    return asset
  },
  verify: () => async () => true,
  hasCosign: () => true,
  warn: (message: string) => void warnings.push(message),
  fileUrlOf: (version: string, path: string) => `${release.url.origin}/v${version}/${path}`,
})
const sources = sourcesWarning([])
const originalPath = process.env.PATH
process.env.PATH = `${fakeBin}:${originalPath}`
process.env.FAKE_DOCKER = fakeDocker
process.env.FAKE_INSTALL = install
const quiet = spyOn(console, 'log').mockImplementation(() => undefined)
afterAll(() => {
  quiet.mockRestore()
  process.env.PATH = originalPath
  health.stop(true)
  release.stop(true)
  rmSync(root, { recursive: true, force: true })
})

const oldCompose = `name: \${SPYRIA_DEPLOYMENT}\n# release 1.2.0\n`
const installed = {
  SPYRIA_DEPLOYMENT: deployment,
  SPYRIA_VERSION: '1.2.0',
  SPYRIA_APP_ORIGIN: 'https://spyria.example.com',
  SPYRIA_LOCAL_PORT: String(health.port),
  CLOUDFLARE_TUNNEL_TOKEN: 'tunnel-token',
  COMPOSE_PROFILES: 'host,cloudflare',
}
beforeEach(() => {
  writeFileSync(join(install, 'compose.yml'), oldCompose)
  writeFileSync(join(install, 'bifrost.json'), '{"release":"1.2.0"}')
  writeFileSync(join(install, '.env'), serializeEnvironment(installed), { mode: 0o600 })
  for (const fixture of [
    'calls',
    'compose-at-backup',
    'env-at-backup',
    'up-fails',
    'pull-fails',
    'ps-fails',
    'live.json',
    'certificate.pem',
    'ps.json',
    'host-container',
    'caddy-container',
    'daemon-down',
    'volumes',
    'volume-in-use',
    'runtimes',
  ])
    rmSync(join(fakeDocker, fixture), { force: true })
  writeFileSync(join(fakeDocker, 'has-workspace'), 'no\n')
  writeFileSync(join(fakeDocker, 'database-exists'), '1\n')
})
const calls = () =>
  existsSync(join(fakeDocker, 'calls')) ? readFileSync(join(fakeDocker, 'calls'), 'utf8').trim().split('\n') : []
const indexOfCall = (part: string) => calls().findIndex((call) => call.includes(part))
const environment = () => parseEnvironment(readFileSync(join(install, '.env'), 'utf8'))

test('spyria upgrade pulls the new release, stops Spyria, backs up both databases before the new release ever starts, then starts it', async () => {
  await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), { sources })
  expect(readFileSync(join(install, 'compose.yml'), 'utf8')).toBe('new compose')
  expect(readFileSync(join(install, 'bifrost.json'), 'utf8')).toBe('{"release":"1.3.0"}')
  const upgraded = environment()
  expect(upgraded).toEqual({
    ...installed,
    SPYRIA_VERSION: '1.3.0',
    SPYRIA_UPDATER_TOKEN: expect.stringMatching(/^[a-f0-9]{64}$/),
    SPYRIA_INSTALL_FOLDER: install,
    SPYRIA_INSTALL_USER: `${process.getuid?.()}:${process.getgid?.()}`,
    SPYRIA_DOCKER_GROUP: expect.any(String),
  })
  const dumps = calls().filter((call) => call.includes('pg_dump'))
  expect(dumps.map((call) => call.split(' -d ')[1]?.split(' ')[0])).toEqual(['spyria', 'bifrost'])
  expect(indexOfCall('pull --quiet')).toBeLessThan(indexOfCall('ps --format json --status running'))
  expect(indexOfCall('ps --format json --status running')).toBeLessThan(indexOfCall('pg_dump'))
  expect(indexOfCall('pg_dump')).toBeLessThan(indexOfCall('up -d --remove-orphans'))
})

test('an upgrade whose images cannot be pulled puts back the release files and the version, and stops and backs up nothing', async () => {
  writeFileSync(join(fakeDocker, 'pull-fails'), '')
  const refusal = await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), { sources }).catch(
    (error: Error) => error.message,
  )
  expect(refusal).toBe(
    'Pulling the images of Spyria 1.3.0 failed (docker compose pull failed): Spyria 1.2.0 keeps running',
  )
  expect(readFileSync(join(install, 'compose.yml'), 'utf8')).toBe(oldCompose)
  expect(environment().SPYRIA_VERSION).toBe('1.2.0')
  expect(calls().filter((call) => /pg_dump|com.docker.compose.project|up -d/.test(call))).toEqual([])
})

test('spyria upgrade to a version without release files changes nothing and backs nothing up', async () => {
  const refusal = await upgrade(install, parseFlags(['upgrade', '9.9.9', '--folder', install]), { sources }).catch(
    (error: Error) => error.message,
  )
  expect(refusal).toBe('Downloading spyria-checksums.txt of Spyria 9.9.9 failed (404)')
  expect(calls()).toEqual([])
  expect(readFileSync(join(install, 'compose.yml'), 'utf8')).toBe(oldCompose)
  expect(environment()).toEqual(installed)
})

test('spyria setup --version backs up both databases while the old release is still in place, and a setup that keeps the version backs nothing up', async () => {
  await setup(parseFlags(['setup', '--unattended', '--no-start', '--folder', install, '--version', '1.3.0']), {
    processEnvironment: {},
    workspaceExistsIn: () => false,
  })
  expect(readFileSync(join(fakeDocker, 'compose-at-backup'), 'utf8')).toBe(oldCompose)
  expect(parseEnvironment(readFileSync(join(fakeDocker, 'env-at-backup'), 'utf8')).SPYRIA_VERSION).toBe('1.2.0')
  expect(calls().filter((call) => call.includes('pg_dump'))).toHaveLength(2)
  expect(environment().SPYRIA_VERSION).toBe('1.3.0')

  rmSync(join(fakeDocker, 'calls'), { force: true })
  await setup(parseFlags(['setup', '--unattended', '--no-start', '--folder', install, '--version', '1.3.0']), {
    processEnvironment: {},
    workspaceExistsIn: () => false,
  })
  expect(calls().filter((call) => call.includes('pg_dump'))).toEqual([])
})

test('spyria restore replaces a database only once confirmed, and backs it up as it is first', async () => {
  const restored = 'spyria-20260101T000000Z.dump'
  rmSync(join(install, 'backups'), { recursive: true, force: true })
  mkdirSync(join(install, 'backups'))
  writeFileSync(join(install, 'backups', restored), 'dump')
  const questions: string[] = []
  const restoreAnswering = (answer: boolean, extra: string[] = []) =>
    restore(install, parseFlags(['restore', `backups/${restored}`, '--folder', install, ...extra]), {
      confirms: (question) => {
        questions.push(question)
        return answer
      },
    })

  const refusal = await restoreAnswering(false).catch((error: Error) => error.message)
  expect(refusal).toBe('Nothing was restored: answer y, or pass --yes to restore without the question')
  expect(questions).toEqual([
    `Replace the spyria database with backups/${restored}? What changed since that backup is lost`,
  ])
  expect(calls().filter((call) => /pg_dump|stop|dropdb|createdb/.test(call))).toEqual([])
  expect(readdirSync(join(install, 'backups'))).toEqual([restored])

  await restoreAnswering(true)
  const safetyCopies = readdirSync(join(install, 'backups')).filter((file) => file !== restored)
  expect(safetyCopies).toHaveLength(1)
  expect(safetyCopies[0]).toStartWith('spyria-')
  expect(calls().filter((call) => call.includes('pg_dump'))).toHaveLength(1)
  expect(indexOfCall('pg_dump')).toBeLessThan(indexOfCall('dropdb'))

  rmSync(join(fakeDocker, 'calls'), { force: true })
  await restoreAnswering(false, ['--yes'])
  expect(questions).toHaveLength(2)
  expect(indexOfCall('dropdb')).toBeGreaterThan(indexOfCall('pg_dump'))
})

test('spyria restore changes nothing when Postgres does not say whether the database exists, rather than skip its backup', async () => {
  const restored = 'spyria-20260101T000000Z.dump'
  mkdirSync(join(install, 'backups'), { recursive: true })
  writeFileSync(join(install, 'backups', restored), 'dump')
  writeFileSync(join(fakeDocker, 'database-exists'), 'unknown')
  const refusal = await restore(
    install,
    parseFlags(['restore', `backups/${restored}`, '--yes', '--folder', install]),
  ).catch((error: Error) => error.message)
  expect(refusal).toBe('Postgres did not say whether the spyria database exists: nothing was changed')
  expect(calls().filter((call) => /pg_dump|stop|dropdb|createdb/.test(call))).toEqual([])
})

test('spyria restore brings back a database that no longer exists, with nothing to back up first', async () => {
  const restored = 'spyria-20260101T000000Z.dump'
  mkdirSync(join(install, 'backups'), { recursive: true })
  writeFileSync(join(install, 'backups', restored), 'dump')
  rmSync(join(fakeDocker, 'database-exists'))
  await restore(install, parseFlags(['restore', `backups/${restored}`, '--yes', '--folder', install]))
  expect(calls().filter((call) => call.includes('pg_dump'))).toEqual([])
  expect(indexOfCall('createdb')).toBeGreaterThan(-1)
  expect(indexOfCall('pg_restore -U spyria -d spyria')).toBeGreaterThan(indexOfCall('createdb'))
})

test('spyria doctor is satisfied when every expected service runs and names the one that does not', () => {
  const services = ['postgres', 'server', 'zero-cache', 'gateway', 'host', 'cloudflared']
  const psOf = (stateOf: (service: string) => string) =>
    writeFileSync(
      join(fakeDocker, 'ps.json'),
      services.map((service) => JSON.stringify({ Service: service, State: stateOf(service) })).join('\n'),
    )
  writeFileSync(join(install, '.env'), serializeEnvironment({ ...installed, ...withSecrets({}) }))
  psOf(() => 'running')
  expect(doctor(install)).toBe(true)
  psOf((service) => (service === 'zero-cache' ? 'exited' : 'running'))
  const printed: string[] = []
  quiet.mockImplementation((...parts) => void printed.push(parts.join(' ')))
  try {
    expect(doctor(install)).toBe(false)
  } finally {
    quiet.mockImplementation(() => undefined)
  }
  expect(printed).toContain('✗ zero-cache is exited')
})

test('spyria doctor names a .env others can read, a default credential and a port published beyond this machine', () => {
  writeFileSync(
    join(install, '.env'),
    serializeEnvironment({ ...installed, ...withSecrets({}), SPYRIA_POSTGRES_PASSWORD: 'spyria' }),
  )
  chmodSync(join(install, '.env'), 0o644)
  writeFileSync(
    join(fakeDocker, 'ps.json'),
    ['postgres', 'server', 'zero-cache', 'gateway', 'host', 'cloudflared']
      .map((service) =>
        JSON.stringify({
          Service: service,
          State: 'running',
          Publishers: service === 'server' ? [{ URL: '0.0.0.0', TargetPort: 3000, PublishedPort: 3300 }] : [],
        }),
      )
      .join('\n'),
  )
  const printed: string[] = []
  quiet.mockImplementation((...parts) => void printed.push(parts.join(' ')))
  try {
    expect(doctor(install)).toBe(false)
  } finally {
    quiet.mockImplementation(() => undefined)
    chmodSync(join(install, '.env'), 0o600)
  }
  expect(printed.filter((line) => line.startsWith('✗'))).toEqual([
    '✗ SPYRIA_POSTGRES_PASSWORD is a default or short value: replace it as the troubleshooting guide shows',
    '✗ .env is open to other users of this machine (mode 644): run chmod 600 on it',
    '✗ server publishes port 3300 on every address, reachable from other machines: publish it on 127.0.0.1 only',
  ])
})

test('setting up again without a runtime host removes the host container this machine runs and stops its runtimes, touches nothing when there was none, and turning the host back on forgets the pairing a leftover host kept', async () => {
  writeFileSync(join(fakeDocker, 'host-container'), 'host-container-id\n')
  writeFileSync(join(fakeDocker, 'runtimes'), 'runtime-a\nruntime-b\n')
  const printed: string[] = []
  quiet.mockImplementation((...parts) => void printed.push(parts.join(' ')))
  try {
    await setup(parseFlags(['setup', '--unattended', '--no-host', '--folder', install, '--version', '1.2.0']), {
      processEnvironment: {},
    })
  } finally {
    quiet.mockImplementation(() => undefined)
  }
  expect(environment().COMPOSE_PROFILES).toBe('cloudflare')
  expect(environment().SPYRIA_INSTALL_HOST_TOKEN).toBeUndefined()
  expect(indexOfCall('--profile host rm --stop --force host')).toBeGreaterThan(-1)
  expect(calls()).toContain('stop runtime-a runtime-b')
  expect(indexOfCall('stop runtime-a runtime-b')).toBeLessThan(indexOfCall('up -d --remove-orphans'))
  expect(printed.join('\n')).toContain('its 2 runtimes are stopped, their files kept')

  rmSync(join(fakeDocker, 'calls'), { force: true })
  rmSync(join(fakeDocker, 'host-container'), { force: true })
  await setup(parseFlags(['setup', '--unattended', '--no-host', '--folder', install, '--version', '1.2.0']), {
    processEnvironment: {},
  })
  expect(indexOfCall('rm --stop --force host')).toBe(-1)
  expect(calls().some((call) => call.startsWith('stop '))).toBe(false)

  rmSync(join(fakeDocker, 'calls'), { force: true })
  writeFileSync(join(fakeDocker, 'host-container'), 'host-container-id\n')
  await setup(parseFlags(['setup', '--unattended', '--host', '--folder', install, '--version', '1.2.0']), {
    processEnvironment: {},
  })
  expect(environment().COMPOSE_PROFILES).toBe('host,cloudflare')
  expect(indexOfCall('rm --stop --force host')).toBeGreaterThan(-1)
  expect(indexOfCall(`volume rm ${deployment}-host`)).toBeGreaterThan(indexOfCall('rm --stop --force host'))
  expect(indexOfCall(`volume rm ${deployment}-host`)).toBeLessThan(indexOfCall('up -d --remove-orphans'))

  rmSync(join(fakeDocker, 'calls'), { force: true })
  await setup(parseFlags(['setup', '--unattended', '--host', '--folder', install, '--version', '1.2.0']), {
    processEnvironment: {},
  })
  expect(indexOfCall('rm --stop --force host')).toBe(-1)
  expect(indexOfCall('volume rm')).toBe(-1)
})

test("turning this machine's host on once a workspace exists takes the command of Add runtime host and refuses to go on without it or when Spyria does not answer, while before the first workspace the install code still serves", async () => {
  writeFileSync(join(install, '.env'), serializeEnvironment({ ...installed, COMPOSE_PROFILES: 'cloudflare' }), {
    mode: 0o600,
  })
  writeFileSync(join(fakeDocker, 'has-workspace'), 'yes\n')
  const hostTurnedOn = (processEnvironment: Record<string, string>) =>
    setup(parseFlags(['setup', '--unattended', '--host', '--folder', install, '--version', '1.2.0']), {
      processEnvironment,
    })

  const refusal = await hostTurnedOn({}).catch((error: Error) => error.message)
  expect(refusal).toBe('SPYRIA_SETUP_HOST_CLAIM_URL is required')
  expect(environment().COMPOSE_PROFILES).toBe('cloudflare')
  rmSync(join(fakeDocker, 'has-workspace'))
  const unanswered = await hostTurnedOn({}).catch((error: Error) => error.message)
  expect(unanswered).toStartWith('Setup cannot tell whether a workspace exists, since Spyria does not answer')
  expect(environment().COMPOSE_PROFILES).toBe('cloudflare')
  expect(indexOfCall('up -d')).toBe(-1)

  writeFileSync(join(fakeDocker, 'has-workspace'), 'yes\n')
  await hostTurnedOn({ SPYRIA_SETUP_HOST_CLAIM_URL: 'https://spyria.example.com/h/ABCD2345' })
  expect(environment()).toMatchObject({
    COMPOSE_PROFILES: 'host,cloudflare',
    SPYRIA_HOST_CLAIM_URL: 'http://server:3000/h/ABCD2345',
  })
  expect(environment().SPYRIA_INSTALL_HOST_TOKEN).toBeUndefined()
  expect(indexOfCall(`volume rm ${deployment}-host`)).toBeLessThan(indexOfCall('up -d --remove-orphans'))
  expect(indexOfCall(`volume rm ${deployment}-host`)).toBeGreaterThan(-1)

  rmSync(join(fakeDocker, 'calls'), { force: true })
  await hostTurnedOn({ SPYRIA_SETUP_HOST_CLAIM_URL: 'https://spyria.example.com/h/ABCD2345' })
  expect(indexOfCall('volume rm')).toBe(-1)
  writeFileSync(join(fakeDocker, 'volume-in-use'), '')
  const inUse = await hostTurnedOn({ SPYRIA_SETUP_HOST_CLAIM_URL: 'https://spyria.example.com/h/WXYZ6789' }).catch(
    (error: Error) => error.message,
  )
  expect(inUse).toBe(`Removing ${deployment}-host failed: Error response from daemon: volume is in use`)
  expect(environment().SPYRIA_HOST_CLAIM_URL).toBe('http://server:3000/h/ABCD2345')
  rmSync(join(fakeDocker, 'volume-in-use'))
  await hostTurnedOn({ SPYRIA_SETUP_HOST_CLAIM_URL: 'https://spyria.example.com/h/WXYZ6789' })
  expect(environment().SPYRIA_HOST_CLAIM_URL).toBe('http://server:3000/h/WXYZ6789')
  expect(indexOfCall(`volume rm ${deployment}-host`)).toBeGreaterThan(-1)

  writeFileSync(join(install, '.env'), serializeEnvironment({ ...installed, COMPOSE_PROFILES: 'cloudflare' }), {
    mode: 0o600,
  })
  writeFileSync(join(fakeDocker, 'has-workspace'), 'no\n')
  await hostTurnedOn({})
  expect(environment().SPYRIA_HOST_CLAIM_URL).toBe(`http://server:3000/h/${environment().SPYRIA_INSTALL_HOST_TOKEN}`)
})

test('setup without the secrets of a deployment whose data this machine still holds refuses before writing anything, also when Docker does not answer, and does not ask Docker once the secrets are back', async () => {
  const secrets = withSecrets({})
  rmSync(join(install, '.env'))
  writeFileSync(
    join(fakeDocker, 'volumes'),
    `${deployment}-postgres-data\n${deployment}-gateway-data\n${deployment}-postgres-data-old\nother-${deployment}-zero-data\n`,
  )
  const setUp = (extra: string[] = []) =>
    setup(
      parseFlags([
        ...['setup', '--unattended', '--no-start', '--folder', install, '--version', '1.2.0'],
        ...['--name', deployment, '--hostname', 'spyria.example.com', ...extra],
      ]),
      {
        cloudflareApiUrl: 'http://127.0.0.1:9',
        processEnvironment: { SPYRIA_SETUP_CLOUDFLARE_TOKEN: 'cloudflare-api-token' },
        workspaceExistsIn: () => false,
      },
    ).catch((error: Error) => error.message)

  expect(await setUp()).toBe(
    `This machine holds the data of an earlier deployment named ${deployment} (${deployment}-postgres-data, ${deployment}-gateway-data), but ${install} has no .env with its secrets: put back the .env you copied off the machine with your backups and run setup again, choose another deployment name with --name, or, to start over without that data, remove it with docker volume rm ${deployment}-postgres-data ${deployment}-gateway-data`,
  )
  expect(existsSync(join(install, '.env'))).toBe(false)
  expect(readFileSync(join(install, 'compose.yml'), 'utf8')).toBe(oldCompose)

  writeFileSync(join(fakeDocker, 'daemon-down'), '')
  expect(await setUp(['--name', 'other'])).toBe(
    'Docker does not answer, so setup cannot tell whether this machine holds the data of an earlier deployment: start Docker and run setup again',
  )
  rmSync(join(fakeDocker, 'daemon-down'))

  writeFileSync(join(install, '.env'), serializeEnvironment({ ...installed, ...secrets }), { mode: 0o600 })
  rmSync(join(fakeDocker, 'calls'), { force: true })
  await setup(parseFlags(['setup', '--unattended', '--no-start', '--folder', install, '--version', '1.2.0']), {
    processEnvironment: {},
    workspaceExistsIn: () => false,
  })
  expect(indexOfCall('volume ls')).toBe(-1)
  expect(environment()).toMatchObject(secrets)
})

test('a setup changing the version that fails after it registered the Microsoft app keeps the new secret next to the old version, so setting up again still backs up before the change', async () => {
  writeFileSync(join(fakeBin, 'az'), '#!/bin/sh\n', { mode: 0o755 })
  const registeredApps: string[] = []
  const az = (azArguments: string[]) => {
    const command = azArguments.slice(0, 3).join(' ')
    if (command === 'ad app list') return { exitCode: 0, output: registeredApps.join('\n') }
    if (command === 'ad app create') {
      registeredApps.push('00000000-0000-4000-8000-000000000000')
      return { exitCode: 0, output: '00000000-0000-4000-8000-000000000000' }
    }
    if (command === 'ad app credential') return { exitCode: 0, output: 'secret-1' }
    return { exitCode: 0, output: 'tenant-1' }
  }
  const setUp = (extra: string[]) =>
    setup(
      parseFlags([
        ...['setup', '--unattended', '--no-start', '--folder', install, '--version', '1.3.0'],
        ...['--microsoft-client-id', 'create', ...extra],
      ]),
      { processEnvironment: {}, az, workspaceExistsIn: () => false },
    )
  try {
    rmSync(join(install, 'bifrost.json'))
    mkdirSync(join(install, 'bifrost.json'))
    const failure = await setUp([]).catch((error: Error) => error.message)
    expect(failure).toContain('EISDIR')
    rmSync(join(install, 'bifrost.json'), { recursive: true })
    expect(environment()).toEqual({
      ...installed,
      SPYRIA_MICROSOFT_CLIENT_ID: '00000000-0000-4000-8000-000000000000',
      SPYRIA_MICROSOFT_CLIENT_SECRET: 'secret-1',
    })

    rmSync(join(fakeDocker, 'calls'), { force: true })
    await setUp([])
    expect(calls().filter((call) => call.includes('pg_dump'))).toHaveLength(2)
    expect(environment()).toMatchObject({ SPYRIA_VERSION: '1.3.0', SPYRIA_MICROSOFT_CLIENT_SECRET: 'secret-1' })
    expect(registeredApps).toHaveLength(1)
  } finally {
    rmSync(join(fakeBin, 'az'), { force: true })
  }
})

const certificateValidUntil2036 = [
  '-----BEGIN CERTIFICATE-----',
  'MIIBbjCCARSgAwIBAgIUEI1iz44ycvwLNLLwMK2fSzVnJEEwCgYIKoZIzj0EAwIw',
  'HTEbMBkGA1UEAwwSc3B5cmlhLmV4YW1wbGUuY29tMB4XDTI2MTExODE3MDY0MVoX',
  'DTM2MTExNTE3MDY0MVowHTEbMBkGA1UEAwwSc3B5cmlhLmV4YW1wbGUuY29tMFkw',
  'EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEOPcqSISqfhYTF+zRkvBlejpTcvUxyFch',
  'SIcSiOxqQYlXdcF/hY9ykjm2puna2+Y+UIk71S3UtHZWxdhzmpKPw6MyMDAwHQYD',
  'VR0OBBYEFATXepNnyoyT9U2dbzDSEDI9rWGyMA8GA1UdEwEB/wQFMAMBAf8wCgYI',
  'KoZIzj0EAwIDSAAwRQIgSunKlHxQNkigcpqUst6vTFiPwe5lKSLqFr/PbTk0yr0C',
  'IQDaZD9gJJHcG3cMz254MeMo1SzLu2//ntXX6rwb0TsOLg==',
  '-----END CERTIFICATE-----',
].join('\n')

test('spyria doctor in direct mode expects a healthy Caddy publishing 80 and 443 on every address, and names a missing certificate', () => {
  const { CLOUDFLARE_TUNNEL_TOKEN: _tunnelToken, ...withoutTunnel } = installed
  writeFileSync(
    join(install, '.env'),
    serializeEnvironment({
      ...withoutTunnel,
      ...withSecrets({}),
      SPYRIA_HTTPS: 'direct',
      COMPOSE_PROFILES: 'host,direct',
    }),
  )
  writeFileSync(
    join(fakeDocker, 'ps.json'),
    ['postgres', 'server', 'zero-cache', 'gateway', 'host', 'caddy']
      .map((service) =>
        JSON.stringify({
          Service: service,
          State: 'running',
          Health: 'healthy',
          Publishers:
            service === 'caddy'
              ? [
                  { URL: '0.0.0.0', TargetPort: 80, PublishedPort: 80 },
                  { URL: '0.0.0.0', TargetPort: 443, PublishedPort: 443 },
                ]
              : [],
        }),
      )
      .join('\n'),
  )
  writeFileSync(join(fakeDocker, 'certificate.pem'), certificateValidUntil2036)
  expect(doctor(install)).toBe(true)
  expect(calls()).toContain(
    `compose --env-file ${install}/.env -f ${install}/compose.yml exec -T caddy sh -c cat /data/caddy/certificates/*/"$0"/"$0".crt spyria.example.com`,
  )

  rmSync(join(fakeDocker, 'certificate.pem'))
  const printed: string[] = []
  quiet.mockImplementation((...parts) => void printed.push(parts.join(' ')))
  try {
    expect(doctor(install)).toBe(false)
  } finally {
    quiet.mockImplementation(() => undefined)
  }
  expect(printed.filter((line) => line.startsWith('✗'))).toEqual([
    '✗ Caddy holds no certificate for spyria.example.com: see spyria compose logs caddy',
  ])
})

test('starting a deployment no longer in direct mode removes the Caddy container and keeps its certificates volume', async () => {
  writeFileSync(join(fakeDocker, 'caddy-container'), 'caddy-container-id\n')
  await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), { sources })
  expect(indexOfCall('--profile direct rm --stop --force caddy')).toBeGreaterThan(-1)
  expect(indexOfCall('--profile direct rm --stop --force caddy')).toBeLessThan(indexOfCall('up -d --remove-orphans'))
  expect(calls().some((call) => call.includes('volume rm'))).toBe(false)
})

test('an upgrade whose new release does not start puts back the release files, the version and both databases, then starts the old release', async () => {
  writeFileSync(join(fakeDocker, 'up-fails'), '')
  const refusal = await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), { sources }).catch(
    (error: Error) => error.message,
  )
  expect(refusal).toBe(
    "Spyria 1.3.0 did not start (its database migration or one of its services failed; the upgrade's output shows the migration log): Spyria 1.2.0 runs again, with the databases as they were before the upgrade",
  )
  expect(readFileSync(join(install, 'compose.yml'), 'utf8')).toBe(oldCompose)
  expect(readFileSync(join(install, 'bifrost.json'), 'utf8')).toBe('{"release":"1.2.0"}')
  expect(environment().SPYRIA_VERSION).toBe('1.2.0')
  expect(environment().SPYRIA_UPDATER_TOKEN).toMatch(/^[a-f0-9]{64}$/)
  const restores = calls().filter((call) => call.includes('pg_restore'))
  expect(restores.map((call) => call.split(' -d ')[1]?.split(' ')[0])).toEqual(['spyria', 'bifrost'])
  const upCalls = calls().flatMap((call, index) => (call.includes('up -d --remove-orphans') ? [index] : []))
  expect(upCalls).toHaveLength(2)
  expect(indexOfCall('pg_restore')).toBeGreaterThan(upCalls[0] ?? -1)
  expect(indexOfCall('pg_restore')).toBeLessThan(upCalls[1] ?? -1)
  const migrationLog = indexOfCall('logs --no-log-prefix --tail 200 migrate')
  expect(migrationLog).toBeGreaterThan(upCalls[0] ?? -1)
  expect(migrationLog).toBeLessThan(indexOfCall('up -d postgres'))
  expect(calls().filter((call) => call.includes(' logs '))).toHaveLength(1)
})

test('an upgrade run by the updater takes the release files of its own image and reports each state in the status file', async () => {
  const releaseFolder = join(root, 'release')
  mkdirSync(releaseFolder, { recursive: true })
  writeFileSync(join(releaseFolder, 'compose.yml'), 'compose of the image')
  writeFileSync(join(releaseFolder, 'bifrost.json'), '{"release":"image"}')
  const statusFile = join(root, 'status.json')
  await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), {
    sources: { ...sources, download: () => async () => Promise.reject(new Error('unreachable')) },
    releaseFilesFolder: releaseFolder,
    statusFile,
  })
  expect(readFileSync(join(install, 'compose.yml'), 'utf8')).toBe('compose of the image')
  expect(JSON.parse(readFileSync(statusFile, 'utf8'))).toMatchObject({ state: 'succeeded', from: '1.2.0', to: '1.3.0' })

  writeFileSync(join(fakeDocker, 'up-fails'), '')
  writeFileSync(join(install, '.env'), serializeEnvironment(installed), { mode: 0o600 })
  await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), {
    releaseFilesFolder: releaseFolder,
    statusFile,
  }).catch(() => undefined)
  const failed = JSON.parse(readFileSync(statusFile, 'utf8'))
  expect(failed).toMatchObject({ state: 'failed', from: '1.2.0', to: '1.3.0' })
  expect(failed.message).toContain('Spyria 1.2.0 runs again')
})

test('an upgrade whose new release answers but whose HTTPS address does not yet is reported as succeeded, without going back', async () => {
  const directInstall = {
    ...installed,
    COMPOSE_PROFILES: 'direct',
    SPYRIA_APP_ORIGIN: 'https://127.0.0.1:9',
  }
  writeFileSync(join(install, '.env'), serializeEnvironment(directInstall), { mode: 0o600 })
  const statusFile = join(root, 'certificate-status.json')
  await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), {
    sources,
    statusFile,
    certificateWaitMilliseconds: 0,
  })
  expect(JSON.parse(readFileSync(statusFile, 'utf8'))).toMatchObject({ state: 'succeeded', from: '1.2.0', to: '1.3.0' })
  expect(environment().SPYRIA_VERSION).toBe('1.3.0')
  expect(calls().filter((call) => call.includes('pg_restore'))).toEqual([])
  expect(quiet.mock.calls.flat().join('\n')).toContain(
    'Spyria 1.3.0 runs, but its address does not answer over HTTPS yet',
  )
})

test('before the backup an upgrade stops every live container of the install but Postgres, restarting ones and those of services the new release dropped included', async () => {
  writeFileSync(
    join(fakeDocker, 'live.json'),
    [
      { Name: `${deployment}-server-1`, Service: 'server', State: 'restarting' },
      { Name: `${deployment}-postgres-1`, Service: 'postgres', State: 'running' },
      { Name: `${deployment}-updater`, Service: 'updater', State: 'paused' },
      { Name: `${deployment}-dropped-1`, Service: 'dropped', State: 'running' },
    ]
      .map((container) => JSON.stringify(container))
      .join('\n'),
  )
  await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), { sources })
  expect(indexOfCall('ps --format json --status running --status restarting --status paused')).toBeGreaterThan(-1)
  const stop = calls().find((call) => call.startsWith('stop '))
  expect(stop).toBe(`stop ${deployment}-server-1 ${deployment}-updater ${deployment}-dropped-1`)
  expect(calls().indexOf(stop ?? '')).toBeLessThan(indexOfCall('pg_dump'))
})

test("an upgrade that cannot list the services leaves Compose's own message on the terminal and reports a plain reason in the status", async () => {
  writeFileSync(join(fakeDocker, 'ps-fails'), '')
  const statusFile = join(root, 'listing-status.json')
  const errors = spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    await upgrade(install, parseFlags(['upgrade', '1.3.0', '--folder', install]), { sources, statusFile }).catch(
      () => undefined,
    )
    expect(errors.mock.calls.flat().join('')).toContain('unknown flag: --status')
  } finally {
    errors.mockRestore()
  }
  const failed = JSON.parse(readFileSync(statusFile, 'utf8'))
  expect(failed.message).toStartWith('Stopping Spyria failed (Listing the services of Spyria failed): ')
  expect(failed.message).not.toContain('unknown flag')
})

test('the release files of an upgrade are the assets its signed checksums cover; a release published before them comes from its tag with a warning, and one that does not match its checksum is refused', async () => {
  const warnings: string[] = []
  expect(await releaseFilesOf('1.3.0', sourcesWarning(warnings))).toEqual({
    compose: 'new compose',
    bifrost: '{"release":"1.3.0"}',
    caddyfile: 'new caddyfile',
  })
  expect(warnings).toEqual([])

  expect(await releaseFilesOf('0.1.0', sourcesWarning(warnings))).toEqual({
    compose: 'compose from the tag',
    bifrost: '{"release":"0.1.0"}',
    caddyfile: undefined,
  })
  expect(warnings).toEqual([
    'Spyria 0.1.0 was published without its release files as assets, so they come from GitHub at v0.1.0, which nothing verifies',
  ])

  expect(await releaseFilesOf('1.4.0', sources).catch((error: Error) => error.message)).toBe(
    'The spyria-compose.yml of Spyria 1.4.0 does not match its checksum',
  )
  expect(
    await releaseFilesOf('1.3.0', { ...sources, verify: () => async () => false }).catch(
      (error: Error) => error.message,
    ),
  ).toBe('The checksums of Spyria 1.3.0 are not signed by its Publish workflow')

  const withoutCosign: string[] = []
  await releaseFilesOf('1.3.0', { ...sourcesWarning(withoutCosign), hasCosign: () => false })
  expect(withoutCosign).toEqual([
    'cosign is missing, so the signature of the release files of Spyria 1.3.0 is not checked, only their checksums',
  ])
})
