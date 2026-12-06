import { afterAll, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serializeEnvironment } from './environment.ts'
import { type CommandResult, type UpdaterSettings, updaterFetch, upgradeCommandOf } from './updater.ts'

const root = mkdtempSync(join(tmpdir(), 'spyria-updater-'))
const folder = join(root, 'install')
const stateFolder = join(root, 'state')
mkdirSync(folder)
mkdirSync(stateFolder)
afterAll(() => rmSync(root, { recursive: true, force: true }))

const images = 'ghcr.io/camil-h'
const digest = `${images}/spyria-updater@sha256:${'d'.repeat(64)}`
const settings: UpdaterSettings = {
  folder,
  token: 't'.repeat(64),
  deployment: 'spyria',
  images,
  user: '1000:1000',
  dockerGroup: '998',
  stateFolder,
}
let commands: string[][] = []
let answers: Record<string, Partial<CommandResult>> = {}
const run = (command: string[]): CommandResult => {
  commands.push(command)
  const answer = Object.entries(answers).find(([prefix]) => command.join(' ').startsWith(prefix))?.[1]
  return { exitCode: 0, output: '', errors: '', ...answer }
}
let published = true
const fetchUpdater = updaterFetch(settings, {
  run,
  isPublished: async () => published,
  now: () => new Date('2026-12-06T10:00:00Z'),
})
const asked = (method: string, path: string, body?: object, token = settings.token) =>
  fetchUpdater(
    new Request(`http://updater:8080${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    }),
  )
const upgradeTo = async (version: string) => {
  const response = await asked('POST', '/upgrade', { version })
  return { status: response.status, body: await response.json().catch(() => null) }
}
const statusFile = join(stateFolder, 'status.json')

beforeEach(() => {
  writeFileSync(join(folder, '.env'), serializeEnvironment({ SPYRIA_DEPLOYMENT: 'spyria', SPYRIA_VERSION: '1.3.0' }))
  rmSync(statusFile, { force: true })
  commands = []
  published = true
  answers = { 'docker image inspect': { output: `other.io/spyria-updater@sha256:${'e'.repeat(64)}\n${digest}\n` } }
})

test('the updater answers only with its token', async () => {
  expect((await asked('GET', '/status', undefined, 'x'.repeat(64))).status).toBe(401)
  expect((await asked('POST', '/upgrade', { version: '1.4.0' }, '')).status).toBe(401)
  expect(commands).toEqual([])
})

test('an upgrade to a newer published release runs the signed updater image of that release by digest', async () => {
  expect(await upgradeTo('1.4.0')).toEqual({ status: 202, body: null })
  expect(commands.map((command) => command.slice(0, 3).join(' '))).toEqual([
    'docker pull --quiet',
    'docker image inspect',
    'cosign verify --certificate-identity-regexp',
    'docker rm -f',
    'docker run -d',
  ])
  expect(commands[2]?.at(-1)).toBe(digest)
  expect(commands.at(-1)).toEqual(upgradeCommandOf(settings, digest, '1.4.0'))
  expect(JSON.parse(readFileSync(statusFile, 'utf8'))).toEqual({
    state: 'running',
    from: '1.3.0',
    to: '1.4.0',
    at: '2026-12-06T10:00:00.000Z',
  })
})

test('the upgrade container gets the socket, the install folder at its own path, the state volume and the Compose network, nothing more', () => {
  const command = upgradeCommandOf(settings, digest, '1.4.0').join(' ')
  expect(command).toContain(`-v ${folder}:${folder}`)
  expect(command).toContain('-v /var/run/docker.sock:/var/run/docker.sock')
  expect(command).toContain('-v spyria-updater-state:/state')
  expect(command).toContain('--network spyria-network')
  expect(command).toContain('--user 1000:1000 --group-add 998')
  expect(command).toContain('--cap-drop ALL --security-opt no-new-privileges --read-only')
  expect(command).toEndWith(`${digest} upgrade 1.4.0 --folder ${folder}`)
})

test.each([
  ['1.3.0', 'version_not_newer'],
  ['1.2.9', 'version_not_newer'],
  ['1.4.0-rc.1', 'version_not_stable'],
  ['latest', 'version_not_stable'],
  ['', 'version_not_stable'],
])('an upgrade to %p is refused with %p before anything is pulled', async (version, error) => {
  expect(await upgradeTo(version)).toMatchObject({ status: 409, body: { error } })
  expect(commands).toEqual([])
})

test('an unpublished version, an image without a signature of the Publish workflow and a running upgrade are refused', async () => {
  published = false
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'version_not_released' } })
  expect(commands).toEqual([])

  published = true
  answers.cosign = { exitCode: 1, errors: 'no matching signatures' }
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'signature_not_verified' } })
  expect(commands.some((command) => command.join(' ').startsWith('docker run'))).toBe(false)

  delete answers.cosign
  answers['docker inspect -f {{.State.Running}}'] = { output: 'true\n' }
  writeFileSync(statusFile, JSON.stringify({ state: 'running', from: '1.3.0', to: '1.4.0', at: '' }))
  commands = []
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'upgrade_running' } })
  expect(commands.some((command) => command.join(' ').startsWith('docker run'))).toBe(false)
})

test('the status reports the version running and the last upgrade, and an upgrade whose container stopped without a result as failed', async () => {
  const status = async () => (await asked('GET', '/status')).json()
  expect(await status()).toEqual({ version: '1.3.0', upgrade: null })
  writeFileSync(statusFile, JSON.stringify({ state: 'running', from: '1.3.0', to: '1.4.0', at: 'then' }))
  answers['docker inspect -f {{.State.Running}}'] = { output: 'false\n' }
  expect(await status()).toEqual({
    version: '1.3.0',
    upgrade: {
      state: 'failed',
      from: '1.3.0',
      to: '1.4.0',
      at: 'then',
      message: 'The upgrade stopped before it finished: docker logs spyria-upgrade on this machine shows why',
    },
  })
})
