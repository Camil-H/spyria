import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { createDocker } from './docker.ts'
import {
  HostUpdateFailed,
  type InspectedContainer,
  removeReplacedContainer,
  replaceContainer,
  replacedContainerOf,
} from './self-update.ts'

setDefaultTimeout(300_000)
const dockerCli = (args: string[], stdin?: string) =>
  Bun.spawnSync(['docker', ...args], { stdin: stdin === undefined ? undefined : Buffer.from(stdin), stderr: 'pipe' })
const dockerRun = (args: string[], stdin?: string) => {
  const result = dockerCli(args, stdin)
  if (result.exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr.toString()}`)
  return result.stdout.toString().trim()
}
const baseImage =
  process.env.SPYRIA_AGENT_IMAGE ||
  (
    await Bun.file(new URL('../../agent/image-id', import.meta.url))
      .text()
      .catch(() => '')
  ).trim()
if (!baseImage || dockerCli(['image', 'inspect', baseImage]).exitCode !== 0)
  throw new Error('Spyria image missing: run bun run agent:build')

const testPrefix = `spyria-test-selfupdate-${crypto.randomUUID().slice(0, 8)}`
const images = testPrefix
const repository = `${images}/spyria-host`
const localBaseImage = `${testPrefix}-base:latest`
const network = `${testPrefix}-net`
const volume = `${testPrefix}-state`
const docker = createDocker(process.env.DOCKER_SOCKET ?? '/var/run/docker.sock', 120_000)
const inspect = (name: string) =>
  docker<InspectedContainer & { State: { Running: boolean } }>('GET', `/containers/${name}/json`)
const isPresent = (name: string) => dockerCli(['container', 'inspect', name]).exitCode === 0

const oldVersion = '0.1.0'
const newVersion = '0.2.0'
const brokenVersion = '0.3.0'
const buildImage = (tag: string, lines: string[]) =>
  dockerRun(['build', '-q', '-t', `${repository}:${tag}`, '-'], [`FROM ${localBaseImage}`, ...lines].join('\n'))
const startHost = (name: string) => {
  dockerRun([
    'run',
    '-d',
    '--name',
    name,
    '--restart',
    'unless-stopped',
    '-e',
    'SPYRIA_DEPLOYMENT=selfupdate',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '-v',
    `${volume}:/state`,
    `${repository}:${oldVersion}`,
    'infinity',
  ])
  dockerRun(['network', 'connect', '--alias', 'spyria-gateway-relay', network, name])
  return inspect(name)
}
const update = async (name: string, version: string) =>
  replaceContainer({
    docker,
    containerName: name,
    images,
    version,
    runningVersion: oldVersion,
    ownHostname: (await inspect(name)).Config.Hostname ?? '',
    pull: async () => {},
  })

beforeAll(() => {
  dockerRun(['tag', baseImage, localBaseImage])
  buildImage(oldVersion, [`ENV SPYRIA_VERSION=${oldVersion}`, 'ENTRYPOINT ["sleep"]'])
  buildImage(newVersion, [`ENV SPYRIA_VERSION=${newVersion}`, 'ENTRYPOINT ["sleep"]'])
  buildImage(brokenVersion, [`ENV SPYRIA_VERSION=${brokenVersion}`, 'ENTRYPOINT ["/missing-host"]'])
  dockerRun(['network', 'create', network])
})
afterAll(() => {
  const containers = dockerRun(['ps', '-aq', '--filter', `name=${testPrefix}`])
    .split('\n')
    .filter(Boolean)
  if (containers.length > 0) dockerCli(['rm', '-f', ...containers])
  dockerCli(['network', 'rm', network])
  dockerCli(['volume', 'rm', volume])
  dockerCli([
    'rmi',
    `${repository}:${oldVersion}`,
    `${repository}:${newVersion}`,
    `${repository}:${brokenVersion}`,
    localBaseImage,
  ])
})

const settingsOf = (container: InspectedContainer) => ({
  binds: container.HostConfig.Binds,
  capDrop: container.HostConfig.CapDrop,
  readOnly: container.HostConfig.ReadonlyRootfs,
  securityOpt: container.HostConfig.SecurityOpt,
  restartPolicy: container.HostConfig.RestartPolicy?.Name,
  cmd: container.Config.Cmd,
  relayAliases: container.NetworkSettings?.Networks?.[network]?.Aliases?.includes('spyria-gateway-relay'),
})

test('a host on image A takes its own name on image B with the same mounts, settings, networks and aliases, and the replaced container goes once the new host has connected', async () => {
  const name = `${testPrefix}-host`
  const old = await startHost(name)

  await update(name, newVersion)

  const updated = await inspect(name)
  expect(updated.Id).not.toBe(old.Id)
  expect(updated.State.Running).toBe(true)
  expect(updated.Config.Image).toBe(`${repository}:${newVersion}`)
  expect(updated.Config.Env).toContain(`SPYRIA_VERSION=${newVersion}`)
  expect(updated.Config.Env).not.toContain(`SPYRIA_VERSION=${oldVersion}`)
  expect(updated.Config.Env).toContain('SPYRIA_DEPLOYMENT=selfupdate')
  expect(settingsOf(updated)).toEqual({ ...settingsOf(old), relayAliases: true })
  const replaced = await inspect(replacedContainerOf(name))
  expect(replaced.Id).toBe(old.Id)
  expect(replaced.HostConfig.RestartPolicy?.Name).toBe('no')

  expect(await removeReplacedContainer(docker, name, updated.Config.Hostname ?? '')).toBe(true)
  expect(isPresent(replacedContainerOf(name))).toBe(false)
})

test('a host whose updated container never connects takes its name and restart policy back', async () => {
  const name = `${testPrefix}-unanswered`
  const old = await startHost(name)

  const handOver = await update(name, newVersion)
  await handOver?.rollBack()

  const restored = await inspect(name)
  expect(restored.Id).toBe(old.Id)
  expect(restored.State.Running).toBe(true)
  expect(restored.HostConfig.RestartPolicy?.Name).toBe('unless-stopped')
  expect(isPresent(replacedContainerOf(name))).toBe(false)
  expect(dockerRun(['ps', '-aq', '--filter', `name=${name}`, '--filter', `ancestor=${repository}:${newVersion}`])).toBe(
    '',
  )
})

test('an updated container that cannot start leaves the old host running under its name with its restart policy', async () => {
  const name = `${testPrefix}-broken`
  const old = await startHost(name)

  const failure = await update(name, brokenVersion).then(
    () => undefined,
    (error: unknown) => error,
  )

  expect(failure).toBeInstanceOf(HostUpdateFailed)
  const restored = await inspect(name)
  expect(restored.Id).toBe(old.Id)
  expect(restored.State.Running).toBe(true)
  expect(restored.HostConfig.RestartPolicy?.Name).toBe('unless-stopped')
  expect(isPresent(replacedContainerOf(name))).toBe(false)
  expect(
    dockerRun(['ps', '-aq', '--filter', `name=${name}`, '--filter', `ancestor=${repository}:${brokenVersion}`]),
  ).toBe('')
})
