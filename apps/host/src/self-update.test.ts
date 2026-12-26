import { expect, test } from 'bun:test'
import { type Docker, DockerError, pullFailureOf } from './docker.ts'
import {
  HostUpdateRefused,
  type InspectedContainer,
  type InspectedImage,
  pullerOf,
  replaceContainer,
  replacementOf,
} from './self-update.ts'

const containerId = 'c0ffee000000111122223333444455556666777788889999aaaabbbbccccdddd'
const hostConfig = {
  Binds: ['spyria-host:/state', '/var/run/docker.sock:/var/run/docker.sock'],
  GroupAdd: ['988'],
  CapDrop: ['ALL'],
  ReadonlyRootfs: true,
  SecurityOpt: ['no-new-privileges'],
  RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
  ExtraHosts: ['host.docker.internal:host-gateway'],
  NetworkMode: 'bridge',
}
const oldImage: InspectedImage = {
  Config: {
    User: '65532',
    Env: ['PATH=/usr/local/bin:/usr/bin', 'SPYRIA_IMAGES=ghcr.io/camil-h', 'SPYRIA_VERSION=0.1.0'],
    Entrypoint: ['/usr/local/bin/spyria-host'],
    Cmd: null,
    Labels: { 'org.opencontainers.image.version': '0.1.0' },
  },
}
const inspectedHost = (labels: Record<string, string> = {}): InspectedContainer => ({
  Id: containerId,
  Name: '/spyria-host',
  Image: 'sha256:old-image',
  Config: {
    Hostname: 'c0ffee000000',
    Image: 'ghcr.io/camil-h/spyria-host:0.1.0',
    User: '65532',
    Env: [
      'SPYRIA_DEPLOYMENT=acme',
      'HTTPS_PROXY=http://proxy:3128',
      'PATH=/usr/local/bin:/usr/bin',
      'SPYRIA_IMAGES=ghcr.io/camil-h',
      'SPYRIA_VERSION=0.1.0',
    ],
    Entrypoint: ['/usr/local/bin/spyria-host'],
    Cmd: ['--personal', 'https://spyria.example.com'],
    Labels: { 'org.opencontainers.image.version': '0.1.0', ...labels },
    StopSignal: 'SIGTERM',
  },
  HostConfig: hostConfig,
  NetworkSettings: {
    Networks: {
      bridge: { Aliases: null },
      'acme-rt-one-net': { Aliases: ['spyria-gateway-relay', 'c0ffee000000', containerId, 'spyria-host'] },
      'acme-rt-two-net': { Aliases: ['spyria-gateway-relay'] },
    },
  },
})

test("the new host keeps its own command, environment, labels, mounts and hardening, takes the new image's own settings, and joins every network with its aliases", () => {
  const replacement = replacementOf(inspectedHost(), oldImage, 'ghcr.io/camil-h/spyria-host:0.2.0')
  expect(replacement.body as Record<string, unknown>).toEqual({
    Image: 'ghcr.io/camil-h/spyria-host:0.2.0',
    Env: ['SPYRIA_DEPLOYMENT=acme', 'HTTPS_PROXY=http://proxy:3128'],
    Cmd: ['--personal', 'https://spyria.example.com'],
    Labels: {},
    StopSignal: 'SIGTERM',
    HostConfig: hostConfig,
  })
  expect(replacement.extraNetworks).toEqual([
    { name: 'acme-rt-one-net', aliases: ['spyria-gateway-relay'] },
    { name: 'acme-rt-two-net', aliases: ['spyria-gateway-relay'] },
  ])
})

test('a host started as root on a user network keeps its user, its own labels and its aliases there', () => {
  const host = inspectedHost({ team: 'platform' })
  host.Config.User = '0'
  host.HostConfig = { ...hostConfig, NetworkMode: 'spyria-net' }
  host.NetworkSettings = { Networks: { 'spyria-net': { Aliases: ['runtime-host', 'c0ffee000000'] } } }
  const replacement = replacementOf(host, oldImage, 'ghcr.io/camil-h/spyria-host:0.2.0')
  expect(replacement.body).toMatchObject({
    User: '0',
    Labels: { team: 'platform' },
    NetworkingConfig: { EndpointsConfig: { 'spyria-net': { Aliases: ['runtime-host'] } } },
  })
  expect(replacement.extraNetworks).toEqual([])
})

const dockerAnswering = (container: InspectedContainer) => {
  const calls: string[] = []
  const docker = (async (method: string, path: string) => {
    calls.push(`${method} ${path}`)
    if (path === '/containers/spyria-host/json') return container
    throw new DockerError(500, 'unexpected')
  }) as Docker
  return { docker, calls }
}
const update = (docker: Docker, images: string | undefined, version = '0.2.0') =>
  replaceContainer({
    docker,
    containerName: 'spyria-host',
    images,
    version,
    runningVersion: '0.1.0',
    ownHostname: 'c0ffee000000',
    pull: async () => {},
  })

test('a host on a local image refuses to update itself, before touching Docker', async () => {
  const { docker, calls } = dockerAnswering(inspectedHost())
  const refusal = update(docker, undefined)
  await expect(refusal).rejects.toBeInstanceOf(HostUpdateRefused)
  await expect(refusal).rejects.toThrow(new Error('This host runs a local image: update it with the command in Spyria'))
  expect(calls).toEqual([])
})

test('a host managed by Docker Compose refuses to update itself and changes nothing', async () => {
  const { docker, calls } = dockerAnswering(inspectedHost({ 'com.docker.compose.project': 'spyria' }))
  const refusal = update(docker, 'ghcr.io/camil-h')
  await expect(refusal).rejects.toBeInstanceOf(HostUpdateRefused)
  await expect(refusal).rejects.toThrow(
    new Error('This host is managed by Docker Compose: update it with spyria upgrade'),
  )
  expect(calls).toEqual(['GET /containers/spyria-host/json'])
})

test('a host whose container is another one refuses, and a host already on the version is done without a swap', async () => {
  const stranger = { ...inspectedHost(), Config: { ...inspectedHost().Config, Hostname: 'someone-else' } }
  await expect(update(dockerAnswering(stranger).docker, 'ghcr.io/camil-h')).rejects.toBeInstanceOf(HostUpdateRefused)
  const { docker, calls } = dockerAnswering(inspectedHost())
  expect(await update(docker, 'ghcr.io/camil-h', '0.1.0')).toBeUndefined()
  expect(calls).toEqual(['GET /containers/spyria-host/json'])
})

test('a host refuses to go back to an older or unreadable version, before pulling anything', async () => {
  for (const version of ['0.0.9', '0.1.0-rc.1', 'latest']) {
    const { docker, calls } = dockerAnswering(inspectedHost())
    const refusal = update(docker, 'ghcr.io/camil-h', version)
    await expect(refusal).rejects.toBeInstanceOf(HostUpdateRefused)
    await expect(refusal).rejects.toThrow(new Error(`This host runs 0.1.0, which is not older than ${version}`))
    expect(calls).toEqual(['GET /containers/spyria-host/json'])
  }
})

test('a pull fails with the reason Docker reports inside its progress stream', async () => {
  expect(pullFailureOf('{"status":"Pulling"}\n{"status":"Downloaded newer image"}\n')).toBeUndefined()
  expect(
    pullFailureOf(
      '{"status":"Pulling"}\nnot json\n{"error":"manifest unknown","errorDetail":{"message":"manifest unknown"}}\n',
    ),
  ).toBe('manifest unknown')
  const paths: string[] = []
  const docker = (async (_method: string, path: string) => {
    paths.push(path)
    return '{"error":"manifest unknown","errorDetail":{"message":"manifest unknown"}}\n'
  }) as Docker
  await expect(pullerOf(docker)('ghcr.io/camil-h/spyria-host', '0.2.0')).rejects.toThrow(
    new Error('Pulling the host image 0.2.0 failed: manifest unknown'),
  )
  expect(paths).toEqual([`/images/create?fromImage=${encodeURIComponent('ghcr.io/camil-h/spyria-host')}&tag=0.2.0`])
})
