import { afterAll, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serializeEnvironment } from './environment.ts'
import { type CommandResult, createUpdater, type UpdaterSettings, updaterFetch, upgradeCommandOf } from './updater.ts'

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
let releasePublished = Promise.withResolvers<boolean>()
const run = async (command: string[]): Promise<CommandResult> => {
  commands.push(command)
  const answer = Object.entries(answers).find(([prefix]) => command.join(' ').startsWith(prefix))?.[1]
  return { exitCode: 0, output: '', errors: '', ...answer }
}
let fetchUpdater = updaterFetch(settings)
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
const storedStatus = () => JSON.parse(readFileSync(statusFile, 'utf8'))
const waitUntil = async (condition: () => boolean) => {
  for (const deadline = Date.now() + 5000; !condition(); await Bun.sleep(5))
    if (Date.now() > deadline) throw new Error('The condition was not met in time')
}
const hasRun = (prefix: string) => commands.some((command) => command.join(' ').startsWith(prefix))

beforeEach(() => {
  writeFileSync(join(folder, '.env'), serializeEnvironment({ SPYRIA_DEPLOYMENT: 'spyria', SPYRIA_VERSION: '1.3.0' }))
  rmSync(statusFile, { force: true })
  commands = []
  releasePublished = Promise.withResolvers<boolean>()
  releasePublished.resolve(true)
  answers = { 'docker image inspect': { output: `other.io/spyria-updater@sha256:${'e'.repeat(64)}\n${digest}\n` } }
  fetchUpdater = updaterFetch(
    settings,
    createUpdater(settings, {
      run,
      isPublished: () => releasePublished.promise,
      now: () => new Date('2026-12-06T10:00:00Z'),
    }),
  )
})

test('the updater answers only with its token', async () => {
  expect((await asked('GET', '/status', undefined, 'x'.repeat(64))).status).toBe(401)
  expect((await asked('POST', '/upgrade', { version: '1.4.0' }, '')).status).toBe(401)
  expect(commands).toEqual([])
})

test('an upgrade to a newer published release is accepted at once, then runs the signed updater image of that release by digest', async () => {
  expect(await upgradeTo('1.4.0')).toEqual({ status: 202, body: null })
  expect(storedStatus()).toEqual({ state: 'running', from: '1.3.0', to: '1.4.0', at: '2026-12-06T10:00:00.000Z' })
  await waitUntil(() => hasRun('docker run'))
  expect(commands.map((command) => command.slice(0, 3).join(' '))).toEqual([
    'docker inspect -f',
    'docker pull --quiet',
    'docker image inspect',
    'cosign verify --certificate-identity-regexp',
    'docker inspect -f',
    'docker rm -f',
    'docker run -d',
  ])
  const verify = commands.find((command) => command[0] === 'cosign') ?? []
  expect(verify[3]).toContain('refs/tags/v1\\.4\\.0$')
  expect(verify.at(-1)).toBe(digest)
  expect(commands.at(-1)).toEqual(upgradeCommandOf(settings, digest, '1.4.0'))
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

test('an unpublished version is refused, and an image without the signature of the Publish workflow ends the upgrade as failed before it runs', async () => {
  releasePublished = Promise.withResolvers<boolean>()
  releasePublished.resolve(false)
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'version_not_released' } })
  expect(hasRun('docker pull')).toBe(false)

  releasePublished = Promise.withResolvers<boolean>()
  releasePublished.resolve(true)
  answers.cosign = { exitCode: 1, errors: 'no matching signatures' }
  expect(await upgradeTo('1.4.0')).toEqual({ status: 202, body: null })
  await waitUntil(() => storedStatus().state === 'failed')
  expect(storedStatus().message).toBe(`${digest} is not signed by the Publish workflow of Spyria 1.4.0`)
  expect(hasRun('docker run')).toBe(false)
})

test('a second upgrade is refused while the first is still being checked, and while its container runs', async () => {
  releasePublished = Promise.withResolvers<boolean>()
  const first = upgradeTo('1.4.0')
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'upgrade_running' } })
  releasePublished.resolve(true)
  expect(await first).toEqual({ status: 202, body: null })
  await waitUntil(() => hasRun('docker run'))

  answers['docker inspect -f {{.State.Running}}'] = { output: 'true\n' }
  commands = []
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'upgrade_running' } })
  expect(hasRun('docker rm')).toBe(false)
})

test('the status reports the version running and the last upgrade, an upgrade whose container stopped without a result as failed, and an unreadable status as none', async () => {
  const status = async () => (await asked('GET', '/status')).json()
  expect(await status()).toEqual({ version: '1.3.0', isAvailable: true, upgrade: null })
  writeFileSync(statusFile, JSON.stringify({ state: 'running', from: '1.3.0', to: '1.4.0', at: 'then' }))
  answers['docker inspect -f {{.State.Running}}'] = { output: 'false\n' }
  expect((await status()).upgrade).toEqual({
    state: 'failed',
    from: '1.3.0',
    to: '1.4.0',
    at: 'then',
    message: 'The upgrade stopped before it finished: docker logs spyria-upgrade on this machine shows why',
  })
  writeFileSync(statusFile, '{"state":"runn')
  expect((await status()).upgrade).toBeNull()
})

test('a folder that is not an install made by spyria setup says the updater cannot upgrade it', async () => {
  rmSync(join(folder, '.env'))
  expect(await (await asked('GET', '/status')).json()).toEqual({ version: '', isAvailable: false, upgrade: null })
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'not_an_install' } })
})

test('an upgrade asked while the container of the last one still runs, after it reported success, is refused', async () => {
  writeFileSync(statusFile, JSON.stringify({ state: 'succeeded', from: '1.2.0', to: '1.3.0', at: 'then' }))
  answers['docker inspect -f {{.State.Running}}'] = { output: 'true\n' }
  expect(await upgradeTo('1.4.0')).toMatchObject({ status: 409, body: { error: 'upgrade_running' } })
  expect(hasRun('docker pull')).toBe(false)
  expect(storedStatus().state).toBe('succeeded')
})
