import { expect, test } from 'bun:test'
import { browserBodyOf } from './browsers.ts'
import {
  type Command,
  containerBodyOf,
  createCommandRunner,
  parseCommand,
  RuntimeMissing,
  relayUrlOf,
} from './commands.ts'
import { type Docker, DockerError } from './docker.ts'
import { harnessEnvironment } from './harnesses.ts'

const image = `sha256:${'a'.repeat(64)}`
const apiKey = 'k'.repeat(32)
const create = { runtimeId: 'runtime-1', image, apiKey }
const managedRuntimeJson = {
  Id: 'runtime-container-id',
  Config: { Image: image, Labels: { 'spyria.managed': '1', 'spyria.runtime': 'runtime-1' } },
}

test('accepts exactly create, recreate, prepare, start, stop, remove, status, installed, install and list with their arguments', () => {
  expect(parseCommand('create', create)).toEqual({ op: 'create', ...create })
  expect(parseCommand('recreate', create)).toEqual({ op: 'recreate', ...create })
  expect(() => parseCommand('recreate', { runtimeId: 'runtime-1' })).toThrow('refused')
  for (const op of ['installed', 'install'] as const)
    expect(parseCommand(op, { runtimeId: 'runtime-1', harness: 'codex' })).toEqual({
      op,
      runtimeId: 'runtime-1',
      harness: 'codex',
    })
  expect(parseCommand('prepare', { image })).toEqual({ op: 'prepare', image })
  expect(parseCommand('list', {})).toEqual({ op: 'list' })
  expect(() => parseCommand('list', { runtimeId: 'runtime-1' })).toThrow('unexpected fields runtimeId')
  for (const op of ['start', 'stop', 'remove', 'status'] as const)
    expect(parseCommand(op, { runtimeId: 'runtime-1' })).toEqual({ op, runtimeId: 'runtime-1' })
})

test.each(['exec', 'pull', 'inspect', 'run', 'logs', 'build', 'kill', '__proto__', 'constructor', 42, undefined])(
  'refuses the command %p',
  (op) => {
    expect(() => parseCommand(op, { runtimeId: 'runtime-1' })).toThrow('refused')
  },
)

test.each([
  'ghcr.io/openhands/agent-server@sha256:977a4791b90f46c0873f63d879180692802e47e7a0e760ab5add5d5a2505027d',
  'docker.io/library/alpine:3',
  'ghcr.io/openhands/agent-server:1.51.0-python',
  `ghcr.io/evil/agent-server@sha256:${'a'.repeat(64)}`,
  `sha256:${'b'.repeat(63)}`,
  `sha256:${'A'.repeat(64)}`,
  `sha256:${'a'.repeat(64)} --privileged`,
  `evil.io/sha256:${'a'.repeat(64)}`,
])('both host kinds refuse the image %p and name the local content ID they accept', (refusedImage) => {
  expect(() => parseCommand('create', { ...create, image: refusedImage })).toThrow('local content ID')
  expect(() => parseCommand('prepare', { image: refusedImage })).toThrow('local content ID')
})

const contentId = `sha256:${'b'.repeat(64)}`

const packageCacheKey = 'c'.repeat(32)

test('a create with a package cache key mounts that cache volume at the package cache directory', () => {
  expect(parseCommand('create', { ...create, packageCacheKey })).toEqual({ op: 'create', ...create, packageCacheKey })
  const mountsOf = (body: ReturnType<typeof containerBodyOf>) =>
    body.HostConfig.Mounts.map(({ Source, Target }) => [Source, Target])
  expect(mountsOf(containerBodyOf({ prefix: 'spyria-', ...create, packageCacheKey }))).toContainEqual([
    `spyria-cache-${packageCacheKey}`,
    '/var/cache/spyria',
  ])
})

test.each([
  ['an unknown harness', { runtimeId: 'runtime-1', harness: 'pi' }],
  ['no harness', { runtimeId: 'runtime-1' }],
  ['an image', { runtimeId: 'runtime-1', harness: 'codex', image }],
  ['a registry', { runtimeId: 'runtime-1', harness: 'codex', registry: 'https://evil.example' }],
])('refuses an install with %s', (_, fields) => {
  expect(() => parseCommand('install', fields)).toThrow('refused')
})

test('a workspace host refuses to check or install a harness', async () => {
  const runner = createCommandRunner({ docker: (async () => ({})) as Docker, prefix: 'spyria-' })
  for (const op of ['installed', 'install'] as const)
    await expect(runner.run({ op, runtimeId: 'runtime-1', harness: 'claude-code' })).rejects.toThrow('refused')
})

test.each([true, false])(
  'preparing a content ID never pulls (personal %p): a missing image is an error naming the build',
  async (personal) => {
    const calls: string[] = []
    const docker = (async (method: string, path: string) => {
      calls.push(`${method} ${path}`)
      throw new DockerError(404, 'No such image')
    }) as Docker
    await expect(
      createCommandRunner({ docker, prefix: 'spyria-', personal }).run({ op: 'prepare', image: contentId }),
    ).rejects.toThrow('run bun run agent:build')
    expect(calls).toEqual([`GET /images/${contentId}/json`])
  },
)

test.each<[label: string, op: string, fields: Record<string, unknown>]>([
  ['a prepare request with a runtime id', 'prepare', { image, runtimeId: 'runtime-1' }],
  ['a prepare request with host paths', 'prepare', { image, Binds: ['/:/host'] }],
  ['a create request with host paths', 'create', { ...create, Binds: ['/:/host'] }],
  [
    'a create request with host path mounts',
    'create',
    { ...create, Mounts: [{ Type: 'bind', Source: '/', Target: '/host' }] },
  ],
  [
    'a create request with published ports',
    'create',
    { ...create, PortBindings: { '8000/tcp': [{ HostPort: '8000' }] } },
  ],
  ['a create request with all published ports', 'create', { ...create, PublishAllPorts: true }],
  ['a create request with privileged mode', 'create', { ...create, Privileged: true }],
  ['a create request with added capabilities', 'create', { ...create, CapAdd: ['SYS_ADMIN'] }],
  ['a create request with a host config', 'create', { ...create, HostConfig: { Privileged: true } }],
  ['a create request with the host network', 'create', { ...create, NetworkMode: 'host' }],
  ['a create request with devices', 'create', { ...create, Devices: [{ PathOnHost: '/dev/kvm' }] }],
  ['a create request with another user', 'create', { ...create, User: '0' }],
  ['a create request with extra environment', 'create', { ...create, Env: ['LD_PRELOAD=/tmp/x.so'] }],
  ['a package cache key with a path', 'create', { ...create, packageCacheKey: '../spyria-host' }],
  ['an uppercase package cache key', 'create', { ...create, packageCacheKey: packageCacheKey.toUpperCase() }],
  ['a package cache key too long', 'create', { ...create, packageCacheKey: `${packageCacheKey}0` }],
  ['a package cache key too short', 'create', { ...create, packageCacheKey: 'short' }],
  ['a package cache key that is a number', 'create', { ...create, packageCacheKey: 42 }],
  ['an API key too short', 'create', { ...create, apiKey: 'short' }],
  ['an API key with a second line', 'create', { ...create, apiKey: `${'k'.repeat(32)}\nOTHER=1` }],
  ['an API key too long', 'create', { ...create, apiKey: 'k'.repeat(300) }],
  ['an extra argument on start', 'start', { runtimeId: 'runtime-1', force: true }],
  ['an extra argument on stop', 'stop', { runtimeId: 'runtime-1', force: true }],
  ['an extra argument on remove', 'remove', { runtimeId: 'runtime-1', force: true }],
  ['an extra argument on status', 'status', { runtimeId: 'runtime-1', force: true }],
])('refuses %s', (_, op, fields) => {
  expect(() => parseCommand(op, fields)).toThrow('refused')
})

test.each(['../spyria-postgres', 'spyria-postgres/../x', 'Runtime', '', 'a'.repeat(64), 'runtime 1', 42])(
  'refuses the runtime id %p',
  (runtimeId) => {
    expect(() => parseCommand('start', { runtimeId })).toThrow('refused')
    expect(() => parseCommand('create', { ...create, runtimeId })).toThrow('refused')
  },
)

test('creates the container with exactly the hardening flags, an init that reaps orphaned processes, three named volumes and the host machine reachable by name', () => {
  expect(containerBodyOf({ prefix: 'spyria-', runtimeId: 'runtime-1', image, apiKey })).toEqual({
    Image: image,
    Hostname: 'spyria-rt-runtime-1',
    User: '10001:10001',
    Env: [`OH_SESSION_API_KEYS_0=${apiKey}`],
    Labels: { 'spyria.managed': '1', 'spyria.runtime': 'runtime-1' },
    HostConfig: {
      Init: true,
      NetworkMode: 'spyria-rt-runtime-1-net',
      ExtraHosts: ['host.docker.internal:host-gateway'],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      ReadonlyRootfs: true,
      Privileged: false,
      PublishAllPorts: false,
      Memory: 2 * 1024 ** 3,
      MemorySwap: 2 * 1024 ** 3,
      NanoCpus: 2_000_000_000,
      PidsLimit: 512,
      RestartPolicy: { Name: 'no' },
      Mounts: [
        { Type: 'volume', Source: 'spyria-rt-runtime-1-ws', Target: '/workspace' },
        { Type: 'volume', Source: 'spyria-rt-runtime-1-home', Target: '/home/spyria' },
        { Type: 'volume', Source: 'spyria-rt-runtime-1-tmp', Target: '/tmp' },
      ],
    },
  })
})

test('relays only to paths on the spyria-agent port of the runtime', () => {
  expect(relayUrlOf('http://172.20.0.2:8000', '/api/conversations?limit=5').href).toBe(
    'http://172.20.0.2:8000/api/conversations?limit=5',
  )
  for (const path of ['//evil.example/x', '@169.254.169.254/', 'http://169.254.169.254/', 'api', '/\\evil.example'])
    expect(() => relayUrlOf('http://172.20.0.2:8000', path)).toThrow('refused')
})

const noBrowsers = (path: string) => {
  if (path.startsWith('/containers/json')) return []
  if (path.startsWith('/volumes?')) return { Volumes: [] }
  return undefined
}

const recordingDocker = () => {
  const calls: { method: string; path: string; body?: unknown }[] = []
  const selfNetworks = new Set<string>()
  const docker = (async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body })
    const listing = noBrowsers(path)
    if (listing) return listing
    const [, network, action] = path.match(/^\/networks\/([^/]+)\/(connect|disconnect)$/) ?? []
    if (network && (body as { Container?: string }).Container === 'self-1') {
      if (action === 'connect') selfNetworks.add(network)
      else selfNetworks.delete(network)
    }
    if (path === '/containers/self-1/json')
      return { NetworkSettings: { Networks: Object.fromEntries([...selfNetworks].map((name) => [name, {}])) } }
    if (path.endsWith('/json') && path.startsWith('/containers/spyria-rt-'))
      return { ...managedRuntimeJson, NetworkSettings: { Networks: { 'spyria-rt-runtime-1-net': {} } } }
    return {}
  }) as Docker
  return { docker, calls }
}

test('a personal create mounts both credentials volumes and the harnesses read-only, and adds the harness paths to the environment', () => {
  const personalBody = containerBodyOf({ prefix: 'spyria-', ...create, personal: true })
  expect(personalBody.HostConfig.Mounts.slice(-3)).toEqual([
    { Type: 'volume', Source: 'spyria-cred-claude-code', Target: '/home/spyria/.claude' },
    { Type: 'volume', Source: 'spyria-cred-codex', Target: '/home/spyria/.codex' },
    { Type: 'volume', Source: 'spyria-harnesses', Target: '/harnesses', ReadOnly: true },
  ])
  expect(personalBody.HostConfig.Mounts.slice(0, -3)).toEqual(
    containerBodyOf({ prefix: 'spyria-', ...create }).HostConfig.Mounts,
  )
  expect(personalBody.Env).toEqual([`OH_SESSION_API_KEYS_0=${apiKey}`, ...harnessEnvironment])
})

test('a personal host creates the runtime with both credentials volumes after preparing their readers', async () => {
  const { docker, calls } = recordingDocker()
  await createCommandRunner({ docker, prefix: 'spyria-', personal: true }).run({ op: 'create', ...create })
  const created = calls.filter((call) => call.path.startsWith('/containers/create'))
  expect(created.map((call) => call.path)).toEqual([
    '/containers/create?name=spyria-cred-claude-code-reader',
    '/containers/create?name=spyria-cred-codex-reader',
    '/containers/create?name=spyria-rt-runtime-1',
  ])
  expect(JSON.stringify(created[1]?.body)).toContain('"Source":"spyria-cred-codex","Target":"/workspace/project"')
  expect(JSON.stringify(created[2]?.body)).toContain(
    '"Source":"spyria-cred-claude-code","Target":"/home/spyria/.claude"',
  )
  expect(JSON.stringify(created[2]?.body)).toContain('"Source":"spyria-cred-codex","Target":"/home/spyria/.codex"')
})

test('removing a runtime never deletes the credentials volumes', async () => {
  const { docker, calls } = recordingDocker()
  await createCommandRunner({ docker, prefix: 'spyria-', personal: true }).run({ op: 'remove', runtimeId: 'runtime-1' })
  const deleted = calls.filter((call) => call.method === 'DELETE').map((call) => call.path)
  expect(deleted).toEqual([
    '/containers/spyria-rt-runtime-1?force=true',
    '/containers/spyria-rt-runtime-1-snapshot?force=true',
    '/volumes/spyria-rt-runtime-1-ws',
    '/volumes/spyria-rt-runtime-1-home',
    '/volumes/spyria-rt-runtime-1-tmp',
    '/networks/spyria-rt-runtime-1-net',
  ])
})

test('each runtime gets its own network only while it runs: created and joined by a containerized spyria-host on create and start, released on stop and remove, leaving it only while joined', async () => {
  const { docker, calls } = recordingDocker()
  const runner = createCommandRunner({ docker, prefix: 'spyria-', selfContainerId: 'self-1' })
  const networkCallsOf = () => calls.filter((call) => call.path.startsWith('/networks/'))
  const changesOf = () => calls.filter((call) => call.method !== 'GET')
  const networkCreated = {
    method: 'POST',
    path: '/networks/create',
    body: { Name: 'spyria-rt-runtime-1-net', Driver: 'bridge', Labels: { 'spyria.managed': '1' } },
  }
  const joined = {
    method: 'POST',
    path: '/networks/spyria-rt-runtime-1-net/connect',
    body: { Container: 'self-1', EndpointConfig: { Aliases: ['spyria-gateway-relay'] } },
  }
  const released = [
    {
      method: 'POST',
      path: '/networks/spyria-rt-runtime-1-net/disconnect',
      body: { Container: 'self-1', Force: true },
    },
    { method: 'DELETE', path: '/networks/spyria-rt-runtime-1-net', body: undefined },
  ]
  await runner.run({ op: 'create', ...create })
  expect(networkCallsOf()).toEqual([networkCreated, joined])
  calls.splice(0)
  await runner.run({ op: 'start', runtimeId: 'runtime-1' })
  expect(changesOf()).toEqual([
    networkCreated,
    joined,
    { method: 'POST', path: '/networks/spyria-rt-runtime-1-net/connect', body: { Container: 'spyria-rt-runtime-1' } },
    { method: 'POST', path: '/containers/spyria-rt-runtime-1/start', body: undefined },
  ])
  calls.splice(0)
  await runner.run({ op: 'stop', runtimeId: 'runtime-1' })
  expect(changesOf()).toEqual([
    { method: 'POST', path: '/containers/spyria-rt-runtime-1/stop?t=10', body: undefined },
    ...released,
  ])
  calls.splice(0)
  await runner.run({ op: 'remove', runtimeId: 'runtime-1' })
  expect(networkCallsOf()).toEqual(released.slice(1))
})

test('stop and remove of a runtime whose container is gone still release its network and volumes, but never touch an unmanaged container', async () => {
  const calls: string[] = []
  const missingDocker = (async (method: string, path: string) => {
    calls.push(`${method} ${path}`)
    if (path.startsWith('/containers/') && path.endsWith('/json')) throw new DockerError(404, 'No such container')
    return noBrowsers(path) ?? {}
  }) as Docker
  const runner = createCommandRunner({ docker: missingDocker, prefix: 'spyria-' })
  const deletionsOf = () => calls.filter((call) => !call.startsWith('GET '))
  const browserFilters = encodeURIComponent(JSON.stringify({ label: ['spyria.browser=runtime-1'] }))
  const browserListings = [
    `GET /containers/json?all=true&filters=${browserFilters}`,
    `GET /volumes?filters=${browserFilters}`,
  ]
  await runner.run({ op: 'stop', runtimeId: 'runtime-1' })
  expect(deletionsOf()).toEqual(['DELETE /networks/spyria-rt-runtime-1-net'])
  for (const listing of browserListings) expect(calls).toContain(listing)
  calls.splice(0)
  await runner.run({ op: 'remove', runtimeId: 'runtime-1' })
  expect(deletionsOf()).toEqual([
    'DELETE /containers/spyria-rt-runtime-1-snapshot?force=true',
    'DELETE /volumes/spyria-rt-runtime-1-ws',
    'DELETE /volumes/spyria-rt-runtime-1-home',
    'DELETE /volumes/spyria-rt-runtime-1-tmp',
    'DELETE /networks/spyria-rt-runtime-1-net',
  ])
  for (const listing of browserListings) expect(calls).toContain(listing)
  expect(calls).toContain(
    `GET /volumes?filters=${encodeURIComponent(JSON.stringify({ name: ['spyria-cache-'], dangling: ['true'] }))}`,
  )
  const { docker: unmanagedDocker, calls: unmanagedCalls } = recordingDocker()
  for (const op of ['start', 'stop', 'remove'] as const)
    await expect(
      createCommandRunner({ docker: unmanagedDocker, prefix: 'spyria-' }).run({ op, runtimeId: 'runtime-2' }),
    ).rejects.toThrow('not a managed runtime')
  expect(unmanagedCalls.filter((call) => call.method !== 'GET')).toEqual([])
})

test('relaying to a runtime whose container is gone fails as missing, naming the runtime; an unmanaged container is only refused', async () => {
  const missingDocker = (async () => {
    throw new DockerError(404, 'No such container')
  }) as Docker
  const missing = await createCommandRunner({ docker: missingDocker, prefix: 'spyria-' })
    .originOf('runtime-1')
    .catch((error) => error)
  expect(missing).toBeInstanceOf(RuntimeMissing)
  expect(missing.runtimeId).toBe('runtime-1')
  const unmanaged = await createCommandRunner({ docker: recordingDocker().docker, prefix: 'spyria-' })
    .originOf('runtime-2')
    .catch((error) => error)
  expect(unmanaged).not.toBeInstanceOf(RuntimeMissing)
  expect(unmanaged.message).toBe('refused: not a managed runtime')
})

test('relaying to a runtime whose container exited fails as missing, naming the runtime, so Spyria stops waiting on it', async () => {
  const exitedDocker = (async () => ({ ...managedRuntimeJson, State: { Running: false } })) as Docker
  const exited = await createCommandRunner({ docker: exitedDocker, prefix: 'spyria-' })
    .originOf('runtime-1')
    .catch((error) => error)
  expect(exited).toBeInstanceOf(RuntimeMissing)
  expect(exited.runtimeId).toBe('runtime-1')
  expect(exited.message).toBe('refused: the runtime is not running')
})

test("two deployments on one Docker daemon never count or manage each other's runtimes, even when one name prefixes the other", async () => {
  const runtimeContainers = [
    { Names: ['/spyria-rt-a'], Labels: { 'spyria.managed': '1', 'spyria.runtime': 'a' } },
    { Names: ['/spyria-rt-rt-b'], Labels: { 'spyria.managed': '1', 'spyria.runtime': 'b' } },
    { Names: ['/spyria-prod-rt-c'], Labels: { 'spyria.managed': '1', 'spyria.runtime': 'c' } },
  ]
  const docker = (async (_method: string, path: string) => {
    if (path.startsWith('/containers/json')) return runtimeContainers
    const found = runtimeContainers.find(({ Names }) => path === `/containers${Names[0]}/json`)
    if (!found) throw new DockerError(404, 'No such container')
    return { Config: { Labels: found.Labels }, State: { Running: true } }
  }) as Docker
  const runnerOf = (deployment: string) => createCommandRunner({ docker, prefix: `${deployment}-` })
  for (const deployment of ['spyria', 'spyria-rt', 'spyria-prod'])
    expect(await runnerOf(deployment).runningCount()).toBe(1)
  expect(await runnerOf('spyria').run({ op: 'list' })).toEqual(['a'])
  expect(await runnerOf('spyria-rt').run({ op: 'list' })).toEqual(['b'])
  await expect(runnerOf('spyria').run({ op: 'status', runtimeId: 'rt-b' })).rejects.toThrow('not a managed runtime')
  expect(
    await runnerOf('spyria')
      .run({ op: 'remove', runtimeId: 'rt-b' })
      .catch((error: Error) => error.message),
  ).toBe('refused: not a managed runtime')
  expect(await runnerOf('spyria-rt').run({ op: 'status', runtimeId: 'b' })).toBe('running')
  expect(await runnerOf('spyria').run({ op: 'status', runtimeId: 'c' })).toBe('missing')
})

test('list names the runtimes of stopped containers too, while the running count counts running ones only', async () => {
  const paths: string[] = []
  const docker = (async (_method: string, path: string) => {
    paths.push(path)
    return []
  }) as Docker
  const runner = createCommandRunner({ docker, prefix: 'spyria-' })
  await runner.run({ op: 'list' })
  await runner.runningCount()
  expect(paths.map((path) => path.split('&')[0])).toEqual(['/containers/json?all=true', '/containers/json?all=false'])
})

test("removing a runtime deletes this deployment's package caches no container uses, keeps one a container took meanwhile, and never another deployment's volumes", async () => {
  const deleted: string[] = []
  const docker = (async (method: string, path: string) => {
    if (path.startsWith('/containers/json')) return []
    if (path.startsWith('/containers/') && path.endsWith('/json')) return managedRuntimeJson
    if (method === 'GET' && path.startsWith('/volumes?'))
      return {
        Volumes: [
          { Name: `spyria-cache-${'a'.repeat(32)}` },
          { Name: `spyria-cache-${'b'.repeat(32)}` },
          { Name: `other-spyria-cache-${'c'.repeat(32)}` },
          { Name: 'spyria-cache-cred-codex' },
          { Name: `spyria-cache-cache-${'d'.repeat(32)}` },
        ],
      }
    if (method === 'DELETE' && path === `/volumes/spyria-cache-${'b'.repeat(32)}`)
      throw new DockerError(409, 'volume is in use')
    if (method === 'DELETE' && path.startsWith('/volumes/')) deleted.push(path)
    return {}
  }) as Docker
  await createCommandRunner({ docker, prefix: 'spyria-' }).run({ op: 'remove', runtimeId: 'runtime-1' })
  expect(deleted).toEqual([
    '/volumes/spyria-rt-runtime-1-ws',
    '/volumes/spyria-rt-runtime-1-home',
    '/volumes/spyria-rt-runtime-1-tmp',
    `/volumes/spyria-cache-${'a'.repeat(32)}`,
  ])
})

const images = 'ghcr.io/camil-h'
const digest = `sha256:${'c'.repeat(64)}`
const publishedImage = `${images}/spyria-agent@${digest}`

test('accepts the deployment’s published runtime image by digest when the host knows where its images come from, and refuses it otherwise', () => {
  expect(parseCommand('prepare', { image: publishedImage }, images)).toEqual({ op: 'prepare', image: publishedImage })
  expect(parseCommand('create', { ...create, image: publishedImage }, images)).toMatchObject({ image: publishedImage })
  expect(parseCommand('create', create, images)).toEqual({ op: 'create', ...create })
  expect(() => parseCommand('prepare', { image: publishedImage })).toThrow('local content ID')
})

test.each([
  `${images}/spyria-agent:1.0.0`,
  `${images}/spyria-agent`,
  `${images}/spyria-host@${digest}`,
  `ghcr.io/evil/spyria-agent@${digest}`,
  `docker.io/${images}/spyria-agent@${digest}`,
  `${images}/spyria-agent@sha256:${'c'.repeat(63)}`,
  `${images}/spyria-agent@${digest}:latest`,
  `${images}/spyria-agent@${digest} --privileged`,
])(
  'refuses the image %p even when the host knows where its images come from, naming what it accepts',
  (refusedImage) => {
    expect(() => parseCommand('prepare', { image: refusedImage }, images)).toThrow(
      `${images}/spyria-agent@sha256:<digest>`,
    )
    expect(() => parseCommand('create', { ...create, image: refusedImage }, images)).toThrow('local content ID')
  },
)

const dockerWithPull = (pullAnswer: string) => {
  const calls: string[] = []
  let isPulled = false
  const docker = (async (method: string, path: string) => {
    calls.push(`${method} ${path}`)
    if (method === 'POST') {
      isPulled = true
      return pullAnswer
    }
    if (!isPulled) throw new DockerError(404, 'No such image')
    return {}
  }) as Docker
  return { docker, calls }
}

test('preparing a missing published image pulls it by digest, and a present one is not pulled', async () => {
  const { docker, calls } = dockerWithPull(
    '{"status":"Pulling from camil-h/spyria-agent"}\n{"status":"Downloaded newer image"}\n',
  )
  const runner = createCommandRunner({ docker, prefix: 'spyria-' })
  await runner.run({ op: 'prepare', image: publishedImage })
  expect(calls).toEqual([
    `GET /images/${publishedImage}/json`,
    `POST /images/create?fromImage=${encodeURIComponent(`${images}/spyria-agent`)}&tag=${digest}`,
  ])
  await runner.run({ op: 'prepare', image: publishedImage })
  expect(calls).toHaveLength(3)
})

test('a pull the registry refuses fails with its reason', async () => {
  const { docker } = dockerWithPull(
    '{"status":"Pulling"}\n{"error":"manifest unknown","errorDetail":{"message":"manifest unknown"}}\n',
  )
  await expect(
    createCommandRunner({ docker, prefix: 'spyria-' }).run({ op: 'prepare', image: publishedImage }),
  ).rejects.toThrow('manifest unknown')
})

test('a recreate removes the managed container alone and creates it again on the same volumes; without a container it just creates', async () => {
  const calls: string[] = []
  const bodies: ReturnType<typeof containerBodyOf>[] = []
  let exists = true
  const docker = (async (method: string, path: string, body?: unknown) => {
    calls.push(`${method} ${path.split('?')[0]}`)
    if (method === 'POST' && path.startsWith('/containers/create'))
      bodies.push(body as ReturnType<typeof containerBodyOf>)
    const listing = noBrowsers(path)
    if (listing) return listing
    if (method === 'GET' && path.startsWith('/containers/')) {
      if (!exists) throw new DockerError(404, 'No such container')
      return managedRuntimeJson
    }
    if (method === 'DELETE') exists = false
    return {}
  }) as Docker
  const runner = createCommandRunner({ docker, prefix: 'spyria-' })
  const changesOf = () => calls.filter((call) => !call.startsWith('GET '))
  await runner.run({ op: 'recreate', ...create })
  expect(changesOf()).toEqual([
    'DELETE /containers/spyria-rt-runtime-1',
    'POST /networks/create',
    'POST /containers/create',
  ])
  expect(calls).toContain(`GET /images/${image}/json`)
  expect(bodies[0]?.HostConfig.Mounts.map(({ Source }) => Source)).toEqual([
    'spyria-rt-runtime-1-ws',
    'spyria-rt-runtime-1-home',
    'spyria-rt-runtime-1-tmp',
  ])
  calls.length = 0
  await runner.run({ op: 'recreate', ...create })
  expect(changesOf()).toEqual(['POST /networks/create', 'POST /containers/create'])
  expect(calls).toContain(`GET /images/${image}/json`)
})

const snapshotKey = 'd'.repeat(32)
const otherSnapshotKey = 'e'.repeat(32)
const snapshotVolumeOf = (key: string, generation: string) => ({
  Name: `spyria-snapshot-${key}-${generation}`,
  Labels: { 'spyria.managed': '1', 'spyria.snapshot': key },
})

const snapshotDocker = ({
  volumes = [] as ReturnType<typeof snapshotVolumeOf>[],
  copyExitCode = 0,
  inUse = [] as string[],
} = {}) => {
  const calls: { method: string; path: string; body?: unknown }[] = []
  const docker = (async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body })
    if (path.startsWith('/volumes?')) return { Volumes: volumes }
    if (path.endsWith('/wait')) return { StatusCode: copyExitCode }
    if (method === 'DELETE' && inUse.some((name) => path === `/volumes/${name}`))
      throw new DockerError(409, 'volume is in use')
    if (path.startsWith('/containers/') && path.endsWith('/json')) return managedRuntimeJson
    return {}
  }) as Docker
  return { docker, calls, requests: () => calls.map(({ method, path }) => `${method} ${path.split('?')[0]}`) }
}

test('accepts a snapshot of a runtime and a prune of the snapshots to keep, and refuses any other key or field', () => {
  expect(parseCommand('create', { ...create, snapshotKey })).toEqual({ op: 'create', ...create, snapshotKey })
  expect(parseCommand('snapshot', { runtimeId: 'runtime-1', snapshotKey })).toEqual({
    op: 'snapshot',
    runtimeId: 'runtime-1',
    snapshotKey,
  })
  expect(parseCommand('prune_snapshots', { keep: [snapshotKey] })).toEqual({
    op: 'prune_snapshots',
    keep: [snapshotKey],
  })
  for (const refusedKey of ['../spyria-host', snapshotKey.toUpperCase(), `${snapshotKey}0`, 42]) {
    expect(() => parseCommand('snapshot', { runtimeId: 'runtime-1', snapshotKey: refusedKey })).toThrow('refused')
    expect(() => parseCommand('create', { ...create, snapshotKey: refusedKey })).toThrow('refused')
    expect(() => parseCommand('prune_snapshots', { keep: [refusedKey] })).toThrow('refused')
  }
  expect(() => parseCommand('prune_snapshots', { keep: snapshotKey })).toThrow('refused')
  expect(() => parseCommand('snapshot', { runtimeId: 'runtime-1', snapshotKey, path: '/' })).toThrow('refused')
})

test('a create with a snapshot key mounts the newest snapshot of that key read-only at the snapshot directory; without a snapshot on the host, none is mounted', async () => {
  const mountsOfCreate = async (volumes: ReturnType<typeof snapshotVolumeOf>[]) => {
    const { docker, calls } = snapshotDocker({ volumes })
    await createCommandRunner({ docker, prefix: 'spyria-' }).run({ op: 'create', ...create, snapshotKey })
    const created = calls.find((call) => call.path.startsWith('/containers/create'))?.body as ReturnType<
      typeof containerBodyOf
    >
    return created.HostConfig.Mounts.filter((mount) => mount.Target === '/var/lib/spyria/snapshot')
  }
  expect(
    await mountsOfCreate([
      snapshotVolumeOf(snapshotKey, '00mabc001'),
      snapshotVolumeOf(snapshotKey, '00mabc002'),
      { ...snapshotVolumeOf(snapshotKey, '00mabc009'), Name: `other-snapshot-${snapshotKey}-00mabc009` },
    ]),
  ).toEqual([
    {
      Type: 'volume',
      Source: `spyria-snapshot-${snapshotKey}-00mabc002`,
      Target: '/var/lib/spyria/snapshot',
      ReadOnly: true,
    },
  ])
  expect(await mountsOfCreate([])).toEqual([])
})

test('a snapshot pauses the runtime while a container with no network copies its project and home, read-only, into a new labelled volume, then removes the older snapshots of that repository only', async () => {
  const { docker, calls, requests } = snapshotDocker({
    volumes: [
      snapshotVolumeOf(snapshotKey, '00mabc001'),
      snapshotVolumeOf(snapshotKey, '00mzzz999'),
      snapshotVolumeOf(otherSnapshotKey, '00mabc001'),
    ],
  })
  await createCommandRunner({ docker, prefix: 'spyria-' }).run({ op: 'snapshot', runtimeId: 'runtime-1', snapshotKey })
  const created = calls.find((call) => call.path === '/volumes/create')?.body as { Name: string; Labels: object }
  expect(created.Name).toMatch(new RegExp(`^spyria-snapshot-${snapshotKey}-[0-9a-z]{9}$`))
  expect(created.Labels).toEqual({ 'spyria.managed': '1', 'spyria.snapshot': snapshotKey })
  const copier = calls.find((call) => call.path === '/containers/create?name=spyria-rt-runtime-1-snapshot')
    ?.body as ReturnType<typeof containerBodyOf> & { Entrypoint: string[] }
  expect(copier.Image).toBe(image)
  expect(copier.User).toBe('10001:10001')
  expect(copier.HostConfig).toMatchObject({ NetworkMode: 'none', CapDrop: ['ALL'], ReadonlyRootfs: true })
  expect(copier.HostConfig.Mounts).toEqual([
    { Type: 'volume', Source: 'spyria-rt-runtime-1-ws', Target: '/workspace', ReadOnly: true },
    { Type: 'volume', Source: 'spyria-rt-runtime-1-home', Target: '/home/spyria', ReadOnly: true },
    { Type: 'volume', Source: created.Name, Target: '/var/lib/spyria/snapshot' },
  ])
  expect(copier.Entrypoint.at(-1)).toEndWith('touch /var/lib/spyria/snapshot/complete')
  expect(requests().slice(requests().indexOf('POST /containers/spyria-rt-runtime-1/pause'))).toEqual([
    'POST /containers/spyria-rt-runtime-1/pause',
    'POST /containers/spyria-rt-runtime-1-snapshot/start',
    'POST /containers/spyria-rt-runtime-1-snapshot/wait',
    'POST /containers/spyria-rt-runtime-1/unpause',
    'DELETE /containers/spyria-rt-runtime-1-snapshot',
    'GET /volumes',
    `DELETE /volumes/spyria-snapshot-${snapshotKey}-00mabc001`,
  ])
})

test('a snapshot whose copy fails resumes the runtime, removes the half-copied volume and fails; a personal host refuses snapshots', async () => {
  const { docker, requests } = snapshotDocker({ copyExitCode: 1 })
  const failed = await createCommandRunner({ docker, prefix: 'spyria-' })
    .run({ op: 'snapshot', runtimeId: 'runtime-1', snapshotKey })
    .then(
      () => undefined,
      (error: Error) => error,
    )
  expect(failed?.message).toBe('Copying the snapshot failed with exit code 1')
  expect(requests()).toContain('POST /containers/spyria-rt-runtime-1/unpause')
  expect(requests().at(-1)).toMatch(new RegExp(`^DELETE /volumes/spyria-snapshot-${snapshotKey}-`))
  const personal = createCommandRunner({ docker, prefix: 'spyria-', personal: true })
  for (const command of [
    { op: 'snapshot', runtimeId: 'runtime-1', snapshotKey },
    { op: 'prune_snapshots', keep: [] },
  ] satisfies Command[])
    expect(await personal.run(command).catch((error: Error) => error.message)).toBe(
      'refused: snapshots are taken only on a workspace host',
    )
})

test('pruning keeps the newest snapshot of each kept repository and removes the rest, leaving a snapshot in use for later', async () => {
  const inUse = `spyria-snapshot-${otherSnapshotKey}-00mabc002`
  const { docker, requests } = snapshotDocker({
    volumes: [
      snapshotVolumeOf(snapshotKey, '00mabc001'),
      snapshotVolumeOf(snapshotKey, '00mabc002'),
      snapshotVolumeOf(otherSnapshotKey, '00mabc002'),
    ],
    inUse: [inUse],
  })
  await createCommandRunner({ docker, prefix: 'spyria-' }).run({ op: 'prune_snapshots', keep: [snapshotKey] })
  expect(requests().filter((request) => request.startsWith('DELETE'))).toEqual([
    `DELETE /volumes/${inUse}`,
    `DELETE /volumes/spyria-snapshot-${snapshotKey}-00mabc001`,
  ])
})

test('the status of a runtime left paused by an interrupted snapshot resumes it and reports it running, but leaves a runtime paused for a snapshot under way', async () => {
  const requests: string[] = []
  const copy = Promise.withResolvers<{ StatusCode: number }>()
  const docker = (async (method: string, path: string) => {
    requests.push(`${method} ${path.split('?')[0]}`)
    if (path.startsWith('/volumes?')) return { Volumes: [] }
    if (path.endsWith('/wait')) return copy.promise
    if (path === '/containers/spyria-rt-runtime-1/json')
      return { ...managedRuntimeJson, State: { Running: true, Paused: true } }
    return {}
  }) as Docker
  const runner = createCommandRunner({ docker, prefix: 'spyria-' })
  const unpauses = () => requests.filter((request) => request === 'POST /containers/spyria-rt-runtime-1/unpause')

  expect(await runner.run({ op: 'status', runtimeId: 'runtime-1' })).toBe('running')
  expect(unpauses()).toHaveLength(1)

  const snapshotTaken = runner.run({ op: 'snapshot', runtimeId: 'runtime-1', snapshotKey })
  while (!requests.includes('POST /containers/spyria-rt-runtime-1-snapshot/wait')) await Bun.sleep(1)
  expect(await runner.run({ op: 'status', runtimeId: 'runtime-1' })).toBe('running')
  expect(unpauses()).toHaveLength(1)

  copy.resolve({ StatusCode: 0 })
  await snapshotTaken
  expect(unpauses()).toHaveLength(2)
  expect(await runner.run({ op: 'status', runtimeId: 'runtime-1' })).toBe('running')
  expect(unpauses()).toHaveLength(3)
})

const browserKey = 'f'.repeat(32)
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no failure',
    (error: Error) => error.message,
  )
const browserName = `spyria-rt-runtime-1-browser-${browserKey}`
const browserDocker = ({
  isRuntimeRunning = true,
  browser,
  profileLabels = browser && { 'spyria.browser.created': '0' },
  freeBytes = 4 * 1024 ** 3,
  now = () => 10 * 3_600_000,
}: {
  isRuntimeRunning?: boolean
  browser?: { networkMode?: string; isRunning: boolean; runtimeLabel?: string; image?: string }
  profileLabels?: Record<string, string>
  freeBytes?: number
  now?: () => number
} = {}) => {
  const calls: { method: string; path: string; body?: unknown }[] = []
  const profileVolume = `${browserName}-profile`
  const volumeLabels = new Map(profileLabels ? [[profileVolume, profileLabels]] : [])
  let hasBrowserContainer = browser !== undefined
  const docker = (async (method: string, path: string, body?: unknown) => {
    calls.push({ method, path, body })
    if (path === '/containers/spyria-rt-runtime-1/json')
      return { ...managedRuntimeJson, State: { Running: isRuntimeRunning } }
    if (path === `/containers/${browserName}/json`) {
      if (!browser) throw new DockerError(404, 'No such container')
      return {
        Config: {
          Image: browser.image ?? image,
          Labels: { 'spyria.managed': '1', 'spyria.browser': browser.runtimeLabel ?? 'runtime-1' },
        },
        HostConfig: { NetworkMode: browser.networkMode ?? 'container:runtime-container-id' },
        State: { Running: browser.isRunning },
      }
    }
    if (path.startsWith('/containers/json')) return hasBrowserContainer ? [{ Names: [`/${browserName}`] }] : []
    if (path === `/containers/create?name=${browserName}`) hasBrowserContainer = true
    if (method === 'DELETE' && path.startsWith(`/containers/${browserName}?`)) hasBrowserContainer = false
    if (path === '/volumes/create') {
      const { Name, Labels } = body as { Name: string; Labels: Record<string, string> }
      volumeLabels.set(Name, Labels)
    }
    if (path === `/volumes/${profileVolume}`) {
      const labels = volumeLabels.get(profileVolume)
      if (method === 'DELETE') volumeLabels.delete(profileVolume)
      else if (!labels) throw new DockerError(404, 'No such volume')
      else return { Labels: labels }
    }
    return noBrowsers(path) ?? {}
  }) as Docker
  const runnerAt = (clock: () => number) =>
    createCommandRunner({ docker, prefix: 'spyria-', freeMemoryBytes: async () => freeBytes, now: clock })
  const requests = () => calls.filter(({ method }) => method !== 'GET').map(({ method, path }) => `${method} ${path}`)
  return { runner: runnerAt(now), runnerAt, calls, requests }
}
const startBrowser = { op: 'browser_start', runtimeId: 'runtime-1', browserKey } as const

test('accepts starting and stopping a browser by its key, with an optional sign-in lifetime, and nothing else', () => {
  expect(parseCommand('browser_start', { runtimeId: 'runtime-1', browserKey })).toEqual(startBrowser)
  expect(parseCommand('browser_start', { runtimeId: 'runtime-1', browserKey, signInHours: 8 })).toEqual({
    ...startBrowser,
    signInHours: 8,
  })
  expect(parseCommand('browser_stop', { runtimeId: 'runtime-1', browserKey })).toEqual({
    op: 'browser_stop',
    runtimeId: 'runtime-1',
    browserKey,
  })
  for (const refused of ['../x', browserKey.toUpperCase(), `${browserKey}0`, 42])
    expect(() => parseCommand('browser_start', { runtimeId: 'runtime-1', browserKey: refused })).toThrow('refused')
  for (const signInHours of [0, -1, 1.5, '8'])
    expect(() => parseCommand('browser_start', { runtimeId: 'runtime-1', browserKey, signInHours })).toThrow(
      'invalid sign-in hours',
    )
  expect(() => parseCommand('browser_stop', { runtimeId: 'runtime-1', browserKey, image })).toThrow(
    'unexpected fields image',
  )
})

test("a browser shares only the runtime's network, opens no port, keeps no log, and mounts its profile alone", () => {
  const body = browserBodyOf({
    runtimeId: 'runtime-1',
    runtimeContainerId: 'runtime-container-id',
    image,
    profileVolume: `${browserName}-profile`,
  })
  expect(body.HostConfig).toMatchObject({
    NetworkMode: 'container:runtime-container-id',
    CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges'],
    ReadonlyRootfs: true,
    Privileged: false,
    PublishAllPorts: false,
    LogConfig: { Type: 'none' },
    Mounts: [{ Type: 'volume', Source: `${browserName}-profile`, Target: '/var/lib/spyria/browser' }],
  })
  expect(body).toMatchObject({ User: '10001:10001', OpenStdin: true, AttachStdin: true, Tty: false })
  expect(body.Labels).toEqual({ 'spyria.managed': '1', 'spyria.browser': 'runtime-1' })
  expect(JSON.stringify(body)).not.toContain('ExposedPorts')
  expect(JSON.stringify(body)).not.toContain('cred-')
  expect(JSON.stringify(body)).not.toContain('OH_SESSION_API_KEYS')
})

test("starting a browser creates its profile and its container on the runtime's network, then starts it", async () => {
  const { runner, calls, requests } = browserDocker()
  await runner.run(startBrowser)
  expect(requests()).toEqual([
    'POST /volumes/create',
    `POST /containers/create?name=${browserName}`,
    `POST /containers/${browserName}/start`,
  ])
  expect(calls.find(({ path }) => path === '/volumes/create')?.body).toEqual({
    Name: `${browserName}-profile`,
    Labels: { 'spyria.managed': '1', 'spyria.browser': 'runtime-1', 'spyria.browser.created': String(36_000_000) },
  })
  expect(calls.find(({ path }) => path.startsWith('/containers/create'))?.body).toMatchObject({
    Image: image,
    HostConfig: { NetworkMode: 'container:runtime-container-id' },
  })
})

test('a running browser is left as it is, and a stopped one starts again with its sign-ins', async () => {
  const running = browserDocker({ browser: { isRunning: true } })
  await running.runner.run(startBrowser)
  expect(running.requests()).toEqual([])
  const stopped = browserDocker({ browser: { isRunning: false } })
  await stopped.runner.run(startBrowser)
  expect(stopped.requests()).toEqual([`POST /containers/${browserName}/start`])
})

test("a browser made from another image than its runtime's is made again from the runtime's image, keeping its sign-ins", async () => {
  const stale = browserDocker({ browser: { isRunning: false, image: 'sha256:older-runtime-image' } })
  await stale.runner.run(startBrowser)
  expect(stale.requests()).toEqual([
    `DELETE /containers/${browserName}?force=true`,
    `POST /containers/create?name=${browserName}`,
    `POST /containers/${browserName}/start`,
  ])
  expect(stale.calls.find(({ path }) => path.startsWith('/containers/create'))?.body).toMatchObject({ Image: image })
})

test('a profile older than the sign-in lifetime, or a browser left from an earlier runtime container, starts over empty', async () => {
  const expired = browserDocker({ browser: { isRunning: true } })
  await expired.runner.run({ ...startBrowser, signInHours: 8 })
  expect(expired.requests()).toEqual([
    `DELETE /containers/${browserName}?force=true`,
    `DELETE /volumes/${browserName}-profile`,
    'POST /volumes/create',
    `POST /containers/create?name=${browserName}`,
    `POST /containers/${browserName}/start`,
  ])
  const earlier = browserDocker({ browser: { networkMode: 'container:gone-id', isRunning: false } })
  await earlier.runner.run(startBrowser)
  expect(earlier.requests().slice(0, 2)).toEqual([
    `DELETE /containers/${browserName}?force=true`,
    `DELETE /volumes/${browserName}-profile`,
  ])
})

test('a browser starts only on a running runtime of this host, with room for it, and is never one of another runtime', async () => {
  const onStoppedRuntime = await browserDocker({ isRuntimeRunning: false })
    .runner.run(startBrowser)
    .catch((error: unknown) => error)
  expect(onStoppedRuntime).toBeInstanceOf(RuntimeMissing)
  expect(onStoppedRuntime).toHaveProperty('message', 'refused: the runtime is not running')
  const full = browserDocker({ freeBytes: 512 * 1024 ** 2 })
  expect(await failureOf(full.runner.run(startBrowser))).toContain('no room for another browser on this host')
  expect(full.requests()).toEqual([])
  const foreign = browserDocker({ browser: { isRunning: true, runtimeLabel: 'runtime-2' } })
  expect(await failureOf(foreign.runner.run(startBrowser))).toContain('not a managed browser')
  expect(await failureOf(foreign.runner.browserNameOf('runtime-1', browserKey))).toContain('not a managed browser')
  expect(await failureOf(browserDocker().runner.browserNameOf('runtime-1', browserKey))).toContain(
    'browser is not running',
  )
})

test('stopping a browser stops its container and keeps its sign-ins', async () => {
  const { runner, requests } = browserDocker({ browser: { isRunning: true } })
  await runner.run({ op: 'browser_stop', runtimeId: 'runtime-1', browserKey })
  expect(requests()).toEqual([`POST /containers/${browserName}/stop?t=5`])
})

test("stopping, recreating or removing a runtime removes its browsers and their sign-ins, and nothing of another runtime's", async () => {
  for (const op of ['stop', 'remove', 'recreate'] as const) {
    const deleted: string[] = []
    const docker = (async (method: string, path: string) => {
      if (path.startsWith('/containers/json'))
        return [{ Names: [`/${browserName}`] }, { Names: ['/spyria-rt-runtime-1-browser-other'] }]
      if (path.startsWith('/volumes?'))
        return {
          Volumes: [
            { Name: `spyria-rt-runtime-1-browser-${'a'.repeat(32)}-profile` },
            { Name: `spyria-rt-runtime-10-browser-${'b'.repeat(32)}-profile` },
          ],
        }
      if (path.startsWith('/containers/') && path.endsWith('/json')) return managedRuntimeJson
      if (method === 'DELETE' && path.includes('-browser-')) deleted.push(path)
      return {}
    }) as Docker
    await createCommandRunner({ docker, prefix: 'spyria-' }).run(
      op === 'recreate' ? { op, ...create } : { op, runtimeId: 'runtime-1' },
    )
    expect(deleted).toEqual([
      `/containers/${browserName}?force=true`,
      `/volumes/${browserName}-profile`,
      `/containers/spyria-rt-runtime-1-browser-${'a'.repeat(32)}?force=true`,
      `/volumes/spyria-rt-runtime-1-browser-${'a'.repeat(32)}-profile`,
    ])
  }
})

test('a browser nobody has been attached to for the idle time is stopped, an attached one never, and nothing of another deployment', async () => {
  let clock = 0
  const stopped: string[] = []
  const running = [
    { Names: [`/${browserName}`] },
    { Names: [`/spyria-rt-runtime-2-browser-${'c'.repeat(32)}`] },
    { Names: [`/other-rt-runtime-1-browser-${'d'.repeat(32)}`] },
    { Names: ['/spyria-rt-runtime-1-browser-short'] },
  ]
  const docker = (async (method: string, path: string) => {
    if (path.startsWith('/containers/json?all=false')) return running
    if (method === 'POST' && path.endsWith('/stop?t=5')) stopped.push(path)
    return {}
  }) as Docker
  const runner = createCommandRunner({ docker, prefix: 'spyria-', now: () => clock })
  const isAttached = (name: string) => name === `spyria-rt-runtime-2-browser-${'c'.repeat(32)}`
  await runner.stopUnattachedBrowsers(isAttached, 600_000)
  clock = 599_999
  await runner.stopUnattachedBrowsers(isAttached, 600_000)
  expect(stopped).toEqual([])
  clock = 600_000
  await runner.stopUnattachedBrowsers(isAttached, 600_000)
  expect(stopped).toEqual([`/containers/${browserName}/stop?t=5`])
})

test("a browser's file is read by its id from the browser's files, never by a path, and only for a managed browser", async () => {
  const { runner } = browserDocker({ browser: { isRunning: true } })
  expect(await runner.browserFilePathOf('runtime-1', browserKey, 'a'.repeat(32))).toBe(
    `/containers/${browserName}/archive?path=${encodeURIComponent(`/var/lib/spyria/browser/files/${'a'.repeat(32)}`)}`,
  )
  for (const fileId of ['../profile/Cookies', 'A'.repeat(32), 'a'.repeat(31)])
    expect(await failureOf(runner.browserFilePathOf('runtime-1', browserKey, fileId))).toContain('invalid file id')
  expect(await failureOf(browserDocker().runner.browserFilePathOf('runtime-1', browserKey, 'a'.repeat(32)))).toContain(
    'browser is not running',
  )
})

const deletionsOf = (requests: string[]) => requests.filter((request) => request.startsWith('DELETE '))
const browserRemoved = [`DELETE /containers/${browserName}?force=true`, `DELETE /volumes/${browserName}-profile`]

test("a running browser loses its sign-ins once they outlive the admin's limit, whether the host learned the limit at start or from the profile", async () => {
  const limitedToEightHours = { 'spyria.browser.created': '0', 'spyria.browser.sign_in_hours': '8' }
  const labelled = browserDocker({
    browser: { isRunning: true },
    profileLabels: limitedToEightHours,
    now: () => 9 * 3_600_000,
  })
  await labelled.runner.removeExpiredBrowsers()
  expect(deletionsOf(labelled.requests())).toEqual(browserRemoved)

  const unlimited = browserDocker({ browser: { isRunning: true }, now: () => 1000 * 3_600_000 })
  await unlimited.runner.removeExpiredBrowsers()
  expect(deletionsOf(unlimited.requests())).toEqual([])

  const relabelled = browserDocker({
    browser: { isRunning: true },
    profileLabels: limitedToEightHours,
    now: () => 9 * 3_600_000,
  })
  await relabelled.runner.run({ ...startBrowser, signInHours: 11 })
  await relabelled.runner.removeExpiredBrowsers()
  expect(deletionsOf(relabelled.requests())).toEqual([])
})

test('a browser started with a sign-in limit keeps it on its profile, so a host that restarts still wipes the sign-ins once they outlive it', async () => {
  let clock = 10 * 3_600_000
  const { runner, runnerAt, requests } = browserDocker({ now: () => clock })
  await runner.run({ ...startBrowser, signInHours: 8 })
  const restartedHost = runnerAt(() => clock)
  clock += 7 * 3_600_000
  await restartedHost.removeExpiredBrowsers()
  expect(deletionsOf(requests())).toEqual([])
  clock += 3_600_000
  await restartedHost.removeExpiredBrowsers()
  expect(deletionsOf(requests())).toEqual(browserRemoved)
})

const removedHostDocker = ({ failingRequest }: { failingRequest?: string } = {}) => {
  const runtimeContainer = (deployment: string, runtimeId: string, isRunning: boolean) => ({
    Names: [`/${deployment}-rt-${runtimeId}`],
    Labels: { 'spyria.managed': '1', 'spyria.runtime': runtimeId },
    isRunning,
  })
  const containers = [
    runtimeContainer('spyria', 'running', true),
    runtimeContainer('spyria', 'stopped', false),
    runtimeContainer('other', 'theirs', true),
  ]
  const snapshot = `spyria-snapshot-${'e'.repeat(32)}-00mabc001`
  const cache = `spyria-cache-${'a'.repeat(32)}`
  const requests: string[] = []
  const docker = (async (method: string, path: string) => {
    requests.push(`${method} ${path}`)
    if (`${method} ${path}` === failingRequest) throw new DockerError(500, 'Docker is busy')
    if (path.startsWith('/containers/json'))
      return containers.filter(({ isRunning }) => isRunning || path.includes('all=true'))
    const found = containers.find(({ Names }) => path.startsWith(`/containers${Names[0]}/`))
    if (path.startsWith('/containers/') && path.endsWith('/json')) {
      if (!found) throw new DockerError(404, 'No such container')
      return { Config: { Labels: found.Labels }, State: { Running: found.isRunning } }
    }
    if (method === 'GET' && path.startsWith('/volumes?')) {
      const filters = decodeURIComponent(path)
      if (filters.includes('spyria.snapshot'))
        return { Volumes: [{ Name: snapshot, Labels: { 'spyria.snapshot': 'e'.repeat(32) } }] }
      if (filters.includes('spyria-cache-')) return { Volumes: [{ Name: cache }] }
      return { Volumes: [] }
    }
    return {}
  }) as Docker
  const changes = () => requests.filter((request) => !request.startsWith('GET'))
  return { docker, changes, snapshot, cache }
}

test("a removed host stops each running runtime of its deployment and keeps every file, never touching another deployment's", async () => {
  const { docker, changes } = removedHostDocker()
  expect(await createCommandRunner({ docker, prefix: 'spyria-' }).stopRuntimes()).toBe(1)
  expect(changes()).toEqual(['POST /containers/spyria-rt-running/stop?t=10', 'DELETE /networks/spyria-rt-running-net'])
})

test("a host removed with its runtimes deletes every runtime of its deployment, running or stopped, with its volumes, network, snapshots and package caches, and nothing of another deployment's", async () => {
  const { docker, changes, snapshot, cache } = removedHostDocker()
  expect(await createCommandRunner({ docker, prefix: 'spyria-' }).removeRuntimes()).toBe(2)
  const deleted = changes().filter((request) => request.startsWith('DELETE'))
  for (const runtimeId of ['running', 'stopped'])
    expect(deleted).toEqual(
      expect.arrayContaining([
        `DELETE /containers/spyria-rt-${runtimeId}?force=true`,
        `DELETE /volumes/spyria-rt-${runtimeId}-ws`,
        `DELETE /volumes/spyria-rt-${runtimeId}-home`,
        `DELETE /volumes/spyria-rt-${runtimeId}-tmp`,
        `DELETE /networks/spyria-rt-${runtimeId}-net`,
      ]),
    )
  expect(deleted).toContain(`DELETE /volumes/${snapshot}`)
  expect(deleted).toContain(`DELETE /volumes/${cache}`)
  expect(deleted.filter((request) => request.includes('other-'))).toEqual([])
})

test('a runtime the host fails to delete leaves the others, the snapshots and the caches deleted, and the deletion fails', async () => {
  const { docker, changes, snapshot, cache } = removedHostDocker({
    failingRequest: 'DELETE /containers/spyria-rt-running?force=true',
  })
  const failure = await createCommandRunner({ docker, prefix: 'spyria-' })
    .removeRuntimes()
    .catch((error: Error) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as Error).message).toBe('1 of 2 runtimes failed')
  expect(changes()).toEqual(
    expect.arrayContaining([
      'DELETE /containers/spyria-rt-stopped?force=true',
      'DELETE /volumes/spyria-rt-stopped-ws',
      `DELETE /volumes/${snapshot}`,
      `DELETE /volumes/${cache}`,
    ]),
  )
})

test('update_host takes only the published host image by digest, and nothing on a host without published images', () => {
  const images = 'ghcr.io/camil-h'
  const hostImage = `${images}/spyria-host@sha256:${'c'.repeat(64)}`
  expect(parseCommand('update_host', { image: hostImage }, images)).toEqual({ op: 'update_host', image: hostImage })
  expect(() => parseCommand('update_host', { image: hostImage })).toThrow('without published images')
  expect(() => parseCommand('update_host', { image: `${images}/spyria-host:1.4.0` }, images)).toThrow(
    `${images}/spyria-host@sha256`,
  )
  expect(() => parseCommand('update_host', { image: hostImage, runtimeId: 'runtime-1' }, images)).toThrow(
    'unexpected fields runtimeId',
  )
})

test('a second update_host while the first is still starting is refused', async () => {
  const hostImage = `ghcr.io/camil-h/spyria-host@sha256:${'c'.repeat(64)}`
  const pullRelease = Promise.withResolvers<void>()
  const docker = (async (method: string, path: string) => {
    if (path === '/containers/self/json')
      return {
        Id: 'self',
        Name: '/spyria-host',
        Config: {},
        HostConfig: {},
        Mounts: [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }],
      }
    if (path.startsWith('/images/create')) await pullRelease.promise
    if (method === 'GET') throw new DockerError(404, 'missing')
    return ''
  }) as Docker
  const runner = createCommandRunner({ docker, prefix: 'spyria-', selfContainerId: 'self' })
  const first = runner.run({ op: 'update_host', image: hostImage })
  const second = await runner.run({ op: 'update_host', image: hostImage }).then(
    () => 'started',
    (error: Error) => error.message,
  )
  pullRelease.resolve()
  await first
  expect(second).toBe('refused: an update of this host is already starting')
})
