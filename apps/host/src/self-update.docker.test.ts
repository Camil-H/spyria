import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { statSync } from 'node:fs'

setDefaultTimeout(600_000)
const socketPath = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock'
const deployment = `spyria-test-${crypto.randomUUID().slice(0, 8)}`
const hostName = `${deployment}-host`
const updaterName = `${hostName}-update`
const registryName = `${deployment}-registry`
const hostFolder = new URL('../', import.meta.url).pathname
const dockerCli = (args: string[], stdin?: string) =>
  Bun.spawnSync(['docker', ...args], { stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin), stderr: 'pipe' })
const docker = (...args: string[]) => {
  const result = dockerCli(args)
  if (result.exitCode !== 0) throw new Error(`docker ${args.join(' ')} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}
const inspected = (container: string, format: string) => dockerCli(['inspect', '-f', format, container])
const isPresent = (container: string) => inspected(container, '{{.Id}}').exitCode === 0
const socketGroup = String(statSync(socketPath).gid)
const waitFor = async (isDone: () => boolean, timeoutMilliseconds: number) => {
  for (const deadline = Date.now() + timeoutMilliseconds; !isDone(); await Bun.sleep(500))
    if (Date.now() > deadline) throw new Error(`The condition was not met within ${timeoutMilliseconds / 1000} s`)
}

let images = ''
let oldImage = ''
let newImage = ''
let brokenImage = ''
const pushedDigestOf = (tag: string) => {
  docker('push', '--quiet', tag)
  return docker('inspect', '-f', '{{index .RepoDigests 0}}', tag)
}

beforeAll(() => {
  docker('run', '-d', '--name', registryName, '-p', '127.0.0.1::5000', 'registry:2.8.3')
  images = `localhost:${docker('port', registryName, '5000').split(':').at(-1)}`
  const buildHost = (version: string) => {
    const tag = `${images}/spyria-host:${version}`
    docker(
      'build',
      '-q',
      '--build-arg',
      `SPYRIA_IMAGES=${images}`,
      '--build-arg',
      `SPYRIA_VERSION=${version}`,
      '-t',
      tag,
      hostFolder,
    )
    return pushedDigestOf(tag)
  }
  oldImage = buildHost('1.0.0')
  newImage = buildHost('2.0.0')
  const brokenTag = `${images}/spyria-host:broken`
  const built = dockerCli(
    ['build', '-q', '-t', brokenTag, '-'],
    `FROM ${newImage}\nENTRYPOINT ["/usr/local/bin/spyria-host", "health"]\n`,
  )
  if (built.exitCode !== 0) throw new Error(built.stderr.toString())
  brokenImage = pushedDigestOf(brokenTag)
})

afterAll(() => {
  for (const container of [hostName, `${hostName}-previous`, updaterName, registryName])
    dockerCli(['rm', '-f', container])
  dockerCli(['volume', 'rm', hostName])
})

const startOldHost = () => {
  for (const container of [hostName, `${hostName}-previous`, updaterName]) dockerCli(['rm', '-f', container])
  return docker(
    'run',
    '-d',
    '--name',
    hostName,
    '--restart',
    'unless-stopped',
    '-e',
    `SPYRIA_DEPLOYMENT=${deployment}`,
    '-e',
    'HTTPS_PROXY=http://proxy.invalid:3128',
    '--group-add',
    socketGroup,
    '-v',
    `${socketPath}:/var/run/docker.sock`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '-v',
    `${hostName}:/state`,
    oldImage,
    '--personal',
    'http://127.0.0.1:9/h/CODE1234',
  )
}
const runUpdater = (oldId: string, image: string) =>
  docker(
    'run',
    '-d',
    '--name',
    updaterName,
    '-e',
    `SPYRIA_DEPLOYMENT=${deployment}`,
    '--group-add',
    socketGroup,
    '-v',
    `${socketPath}:/var/run/docker.sock`,
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    newImage,
    'replace',
    oldId,
    image,
  )
const isUpdaterDone = () =>
  !isPresent(updaterName) || inspected(updaterName, '{{.State.Running}}').stdout.toString().trim() === 'false'

test('a host replaced by the updater runs the new image under its own name with its arguments, environment, volume and socket, and the old one is gone', async () => {
  const oldId = startOldHost()
  runUpdater(oldId, newImage)
  await waitFor(isUpdaterDone, 120_000)
  expect(isPresent(updaterName)).toBe(false)
  expect(isPresent(`${hostName}-previous`)).toBe(false)
  expect(isPresent(oldId)).toBe(false)
  const replacement = JSON.parse(docker('inspect', hostName))[0]
  expect(replacement.Config.Image).toBe(newImage)
  expect(replacement.State.Running).toBe(true)
  expect(replacement.Config.Cmd).toEqual(['--personal', 'http://127.0.0.1:9/h/CODE1234'])
  expect(replacement.Config.Env).toEqual(
    expect.arrayContaining([
      `SPYRIA_DEPLOYMENT=${deployment}`,
      'HTTPS_PROXY=http://proxy.invalid:3128',
      'SPYRIA_VERSION=2.0.0',
    ]),
  )
  expect(replacement.Config.Env).not.toContain('SPYRIA_VERSION=1.0.0')
  expect(replacement.HostConfig.Binds).toEqual(
    expect.arrayContaining([`${socketPath}:/var/run/docker.sock`, `${hostName}:/state`]),
  )
  expect(replacement.HostConfig.RestartPolicy.Name).toBe('unless-stopped')
  expect(replacement.HostConfig.ReadonlyRootfs).toBe(true)
  expect(replacement.HostConfig.GroupAdd).toEqual([socketGroup])
})

test('a replacement that stops is removed and the old host runs again under its own name', async () => {
  const oldId = startOldHost()
  runUpdater(oldId, brokenImage)
  await waitFor(isUpdaterDone, 180_000)
  expect(inspected(updaterName, '{{.State.ExitCode}}').stdout.toString().trim()).toBe('1')
  expect(isPresent(`${hostName}-previous`)).toBe(false)
  await waitFor(() => inspected(hostName, '{{.State.Running}}').stdout.toString().trim() === 'true', 30_000)
  expect(inspected(hostName, '{{.Id}}').stdout.toString().trim()).toBe(oldId)
  expect(inspected(hostName, '{{.Config.Image}}').stdout.toString().trim()).toBe(oldImage)
})
