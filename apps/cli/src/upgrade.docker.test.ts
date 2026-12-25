import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { upgrade } from './commands.ts'
import { composeCommandOf } from './compose.ts'
import { parseEnvironment, serializeEnvironment } from './environment.ts'
import { parseFlags } from './flags.ts'

const hasDocker =
  Bun.which('docker') !== null &&
  Bun.spawnSync(['docker', 'info'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0
if (!hasDocker) console.warn('Skipping the upgrade Docker test: Docker is unavailable')
const deployment = `spyria-test-upgrade-${crypto.randomUUID().slice(0, 8)}`
const folder = mkdtempSync(join(tmpdir(), `${deployment}-`))
const releaseFolder = join(folder, 'release-2')
mkdirSync(releaseFolder)
const health = Bun.serve({ port: 0, fetch: () => new Response('ok') })
const sleeper = (name: string, extra: string[] = []) => [
  `  ${name}:`,
  '    image: postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579',
  '    entrypoint: [sleep, infinity]',
  ...extra,
]
const releaseOne = [
  `name: ${deployment}`,
  'services:',
  '  postgres:',
  '    image: postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579',
  '    environment: { POSTGRES_USER: spyria, POSTGRES_PASSWORD: test, POSTGRES_DB: spyria }',
  '    healthcheck: { test: pg_isready -h 127.0.0.1 -U spyria -d spyria, interval: 1s, retries: 60 }',
  ...sleeper('server'),
  ...sleeper('zero-cache'),
  ...sleeper('gateway'),
  '',
].join('\n')
const releaseTwo = releaseOne.replace(
  '  server:\n    image: postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579\n    entrypoint: [sleep, infinity]\n',
  [
    '  migrate:',
    '    image: postgres:18.7@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579',
    '    environment: { PGPASSWORD: test }',
    `    entrypoint: [sh, -c, "psql -h postgres -U spyria -d spyria -c 'create table added_by_two (id int)' && exit 1"]`,
    '    depends_on: { postgres: { condition: service_healthy } }',
    ...sleeper('server', ['    depends_on: { migrate: { condition: service_completed_successfully } }']),
    '',
  ].join('\n'),
)
writeFileSync(join(folder, 'compose.yml'), releaseOne)
writeFileSync(join(folder, 'bifrost.json'), '{"release":1}')
writeFileSync(join(releaseFolder, 'compose.yml'), releaseTwo)
writeFileSync(join(releaseFolder, 'bifrost.json'), '{"release":2}')
writeFileSync(
  join(folder, '.env'),
  serializeEnvironment({
    SPYRIA_DEPLOYMENT: deployment,
    SPYRIA_VERSION: '1.0.0',
    SPYRIA_LOCAL_PORT: String(health.port),
  }),
  { mode: 0o600 },
)
const compose = (...composeArguments: string[]) =>
  Bun.spawnSync(composeCommandOf(folder, composeArguments), { cwd: folder, stdout: 'pipe', stderr: 'pipe' })
const sql = (database: string, statement: string) => {
  const result = compose('exec', '-T', 'postgres', 'psql', '-U', 'spyria', '-d', database, '-tAc', statement)
  if (result.exitCode !== 0) throw new Error(`${statement} failed: ${result.stderr.toString().trim()}`)
  return result.stdout.toString().trim()
}

afterAll(() => {
  if (hasDocker) compose('--profile', '*', 'down', '--volumes', '--timeout', '1')
  health.stop(true)
  rmSync(folder, { recursive: true, force: true })
})

test.skipIf(!hasDocker)(
  'an upgrade whose migration fails leaves the old release running with its files, its version and the databases as they were before',
  async () => {
    expect(compose('up', '-d', '--wait').exitCode).toBe(0)
    sql('spyria', "create table notes (body text); insert into notes values ('before')")
    sql('spyria', "create role bifrost login password 'test'")
    sql('spyria', 'create database bifrost owner bifrost')
    const statusFile = join(folder, 'status.json')

    const failure = await upgrade(folder, parseFlags(['upgrade', '2.0.0']), {
      releaseFilesFolder: releaseFolder,
      statusFile,
    }).catch((error: Error) => error.message)

    expect(failure).toStartWith('Spyria 2.0.0 did not start (its database migration or one of its services failed')
    expect(readFileSync(join(folder, 'compose.yml'), 'utf8')).toBe(releaseOne)
    expect(readFileSync(join(folder, 'bifrost.json'), 'utf8')).toBe('{"release":1}')
    expect(parseEnvironment(readFileSync(join(folder, '.env'), 'utf8')).SPYRIA_VERSION).toBe('1.0.0')
    expect(readdirSync(folder).filter((name) => name.startsWith('.release-'))).toEqual([])
    expect(sql('spyria', "select to_regclass('added_by_two') is null")).toBe('t')
    expect(sql('spyria', 'select body from notes')).toBe('before')
    expect(JSON.parse(readFileSync(statusFile, 'utf8'))).toMatchObject({ state: 'failed', from: '1.0.0', to: '2.0.0' })
    expect(compose('ps', '--status', 'running', '--quiet', 'server').stdout.toString().trim()).not.toBe('')
  },
  300_000,
)
