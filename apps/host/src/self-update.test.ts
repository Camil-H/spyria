import { expect, test } from 'bun:test'
import { type Docker, DockerError } from './docker.ts'
import {
  canReplaceItself,
  extraNetworksOf,
  type HostContainer,
  isAcceptedHostImage,
  replaceHost,
  replacementBodyOf,
  startHostUpdate,
  updaterBodyOf,
} from './self-update.ts'

const images = 'ghcr.io/camil-h'
const newImage = `${images}/spyria-host@sha256:${'c'.repeat(64)}`
const dockerSocket = '/var/run/docker.sock'
const oldImageConfig = {
  Env: ['PATH=/usr/bin', 'SPYRIA_VERSION=1.3.0', `SPYRIA_IMAGES=${images}`],
  Entrypoint: ['/usr/local/bin/spyria-host'],
  User: '65532',
  WorkingDir: '',
  Labels: { 'org.opencontainers.image.version': '1.3.0' },
}
const hostContainer = (overrides: Partial<HostContainer> = {}): HostContainer => ({
  Id: 'a1b2c3d4e5f6a7b8',
  Name: '/spyria-host',
  Image: `sha256:${'d'.repeat(64)}`,
  Config: {
    Hostname: 'a1b2c3d4e5f6',
    Image: `${images}/spyria-host:1.3.0`,
    Env: [...oldImageConfig.Env, 'HTTPS_PROXY=http://proxy:3128', 'SPYRIA_DEPLOYMENT=spyria'],
    Entrypoint: oldImageConfig.Entrypoint,
    Cmd: ['--personal', 'https://spyria.example.com'],
    User: oldImageConfig.User,
    WorkingDir: '',
    Labels: { ...oldImageConfig.Labels, team: 'platform' },
  },
  HostConfig: {
    NetworkMode: 'bridge',
    Binds: ['spyria-host:/state', '/var/run/docker.sock:/var/run/docker.sock'],
    GroupAdd: ['998'],
    CapDrop: ['ALL'],
    RestartPolicy: { Name: 'unless-stopped' },
  },
  NetworkSettings: {
    Networks: {
      bridge: { Aliases: null },
      'spyria-rt-runtime-1-net': { Aliases: ['spyria-gateway-relay', 'a1b2c3d4e5f6'] },
    },
  },
  Mounts: [
    { Type: 'volume', Source: 'spyria-host', Destination: '/state' },
    { Type: 'bind', Source: '/run/user/1000/docker.sock', Destination: dockerSocket },
  ],
  ...overrides,
})

const fakeDocker = (answers: Record<string, unknown> = {}, failures: Record<string, number> = {}) => {
  const calls: string[] = []
  const bodies = new Map<string, unknown>()
  const docker = (async (method: string, path: string, body?: unknown) => {
    const call = `${method} ${path}`
    calls.push(call)
    if (body !== undefined) bodies.set(call, body)
    const failure = Object.entries(failures).find(([prefix]) => call.startsWith(prefix))
    if (failure) throw new DockerError(failure[1], `${call} failed`)
    const answer = Object.entries(answers).find(([prefix]) => call.startsWith(prefix))
    if (!answer && method === 'GET') throw new DockerError(404, `${call} found nothing`)
    return answer?.[1] ?? {}
  }) as Docker
  return { docker, calls, bodies }
}

test.each([
  [newImage, true],
  [`${images}/spyria-host:1.4.0`, false],
  [`${images}/spyria-agent@sha256:${'c'.repeat(64)}`, false],
  [`ghcr.io/evil/spyria-host@sha256:${'c'.repeat(64)}`, false],
  [`${images}/spyria-host@sha256:${'c'.repeat(63)}`, false],
  [`${newImage} --privileged`, false],
])('the host accepts only its own published image by digest: %p is %p', (image, isAccepted) => {
  expect(isAcceptedHostImage(image, images)).toBe(isAccepted)
  expect(isAcceptedHostImage(image, undefined)).toBe(false)
})

test('a host started by the Compose file of an install, under another name, or without the Docker socket, does not replace itself', () => {
  const expected = { dockerSocket, hostContainer: 'spyria-host' }
  expect(canReplaceItself(hostContainer(), expected)).toBe(true)
  const composed = hostContainer()
  expect(
    canReplaceItself(
      { ...composed, Config: { ...composed.Config, Labels: { 'com.docker.compose.project': 'spyria' } } },
      expected,
    ),
  ).toBe(false)
  expect(canReplaceItself(hostContainer({ Name: '/my-host' }), expected)).toBe(false)
  expect(canReplaceItself(hostContainer({ Mounts: [] }), expected)).toBe(false)
})

test('the replacement keeps what was given to the old host and takes everything that came from its image from the new one', () => {
  const body = replacementBodyOf(hostContainer(), oldImageConfig, newImage)
  expect(body).toEqual({
    Cmd: ['--personal', 'https://spyria.example.com'],
    Image: newImage,
    Env: ['HTTPS_PROXY=http://proxy:3128', 'SPYRIA_DEPLOYMENT=spyria'],
    Labels: { team: 'platform' },
    HostConfig: hostContainer().HostConfig,
  })
})

test('a user given to the old host, like root on rootless Docker, is kept', () => {
  const container = hostContainer()
  const body = replacementBodyOf({ ...container, Config: { ...container.Config, User: '0' } }, oldImageConfig, newImage)
  expect(body).toMatchObject({ User: '0' })
})

test('the replacement joins the runtime networks of the old host under the relay alias, without the old container id', () => {
  expect(extraNetworksOf(hostContainer())).toEqual([
    { network: 'spyria-rt-runtime-1-net', aliases: ['spyria-gateway-relay'] },
  ])
})

test('the default network reported as default is the bridge network, and host or none are never joined again', () => {
  const container = hostContainer()
  const onDefault = {
    ...container,
    HostConfig: { ...container.HostConfig, NetworkMode: 'default' },
    NetworkSettings: { Networks: { bridge: { Aliases: null }, host: { Aliases: null } } },
  }
  expect(extraNetworksOf(onDefault)).toEqual([])
})

test('a domain name given to the old host is kept', () => {
  const container = hostContainer()
  const body = replacementBodyOf(
    { ...container, Config: { ...container.Config, Domainname: 'hosts.example.com' } },
    oldImageConfig,
    newImage,
  )
  expect(body).toMatchObject({ Domainname: 'hosts.example.com' })
})

test('the updater runs the new image with only the Docker socket, the socket group, no network and no capabilities', () => {
  expect(updaterBodyOf(hostContainer(), newImage, dockerSocket)).toEqual({
    Image: newImage,
    Cmd: ['replace', 'a1b2c3d4e5f6a7b8', newImage],
    User: '65532',
    Env: ['SPYRIA_DEPLOYMENT=spyria'],
    Labels: { 'spyria.managed': '1' },
    HostConfig: {
      Binds: ['/run/user/1000/docker.sock:/var/run/docker.sock'],
      GroupAdd: ['998'],
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      ReadonlyRootfs: true,
      RestartPolicy: { Name: 'no' },
    },
  })
})

const updateStartedWith = (answers: Record<string, unknown>) => {
  const fake = fakeDocker({ 'GET /containers/self/json': hostContainer(), ...answers })
  const pulled: string[] = []
  const started = startHostUpdate({
    docker: fake.docker,
    selfContainerId: 'self',
    hostContainer: 'spyria-host',
    image: newImage,
    dockerSocket,
    pull: async (image) => void pulled.push(image),
  }).then(
    () => 'started',
    (error: Error) => error.message,
  )
  return { ...fake, pulled, started }
}

test('starting an update pulls the new image, removes an updater an earlier attempt left stopped and starts a new one', async () => {
  const { calls, pulled, started } = updateStartedWith({
    'GET /containers/spyria-host-update/json': { State: { Running: false } },
  })
  expect(await started).toBe('started')
  expect(pulled).toEqual([newImage])
  expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([
    'DELETE /containers/spyria-host-update?force=true',
    'DELETE /containers/spyria-host-update?force=true',
    'POST /containers/create?name=spyria-host-update',
    'POST /containers/spyria-host-update/start',
  ])
})

test('an update asked while another one runs is refused and leaves the running updater alone', async () => {
  const { calls, pulled, started } = updateStartedWith({
    'GET /containers/spyria-host-update/json': { State: { Running: true } },
  })
  expect(await started).toContain('already running')
  expect(pulled).toEqual([])
  expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([])
})

test('a host outside a container, or started by the Compose file of an install, refuses to update itself before pulling', async () => {
  const container = hostContainer()
  const composed = { ...container, Config: { ...container.Config, Labels: { 'com.docker.compose.project': 'x' } } }
  const { docker } = fakeDocker({ 'GET /containers/self/json': composed })
  const pulled: string[] = []
  const pull = async (image: string) => void pulled.push(image)
  const messageOf = (update: Promise<unknown>) =>
    update.then(
      () => 'updated',
      (error: Error) => error.message,
    )
  const hostContainerName = 'spyria-host'
  expect(
    await messageOf(startHostUpdate({ docker, hostContainer: hostContainerName, image: newImage, dockerSocket, pull })),
  ).toContain('does not run in a container')
  expect(
    await messageOf(
      startHostUpdate({
        docker,
        selfContainerId: 'self',
        hostContainer: hostContainerName,
        image: newImage,
        dockerSocket,
        pull,
      }),
    ),
  ).toContain('updated with its Spyria install')
  expect(pulled).toEqual([])
})

const replacing = (answers: Record<string, unknown>, failures: Record<string, number> = {}) => {
  const fake = fakeDocker(
    {
      'GET /containers/old-id/json': hostContainer({ Id: 'old-id' }),
      'GET /images/': { Config: oldImageConfig },
      'POST /containers/create?name=spyria-host': { Id: 'new-id' },
      ...answers,
    },
    failures,
  )
  const replaced = replaceHost({
    docker: fake.docker,
    containerId: 'old-id',
    image: newImage,
    images,
    hostContainer: 'spyria-host',
    sleep: async () => {},
  })
  return { ...fake, replaced }
}

test('a replacement that keeps running takes the name of the old host, which is then deleted', async () => {
  const { calls, replaced } = replacing({ 'GET /containers/new-id/json': { State: { Running: true } } })
  await replaced
  expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([
    'POST /containers/old-id/stop?t=10',
    'POST /containers/old-id/rename?name=spyria-host-previous',
    'POST /containers/create?name=spyria-host',
    'POST /networks/spyria-rt-runtime-1-net/connect',
    'POST /containers/new-id/start',
    'DELETE /containers/old-id?force=true',
  ])
})

test('a previous host left stopped by an interrupted update is removed first; one still running stops the update before anything changes', async () => {
  const stale = replacing({
    'GET /containers/spyria-host-previous/json': { State: { Running: false } },
    'GET /containers/new-id/json': { State: { Running: true } },
  })
  await stale.replaced
  expect(stale.calls.filter((call) => !call.startsWith('GET'))[0]).toBe(
    'DELETE /containers/spyria-host-previous?force=true',
  )
  const running = replacing({ 'GET /containers/spyria-host-previous/json': { State: { Running: true } } })
  const error = await running.replaced.catch((rejection: Error) => rejection)
  expect((error as Error).message).toContain('spyria-host-previous still runs')
  expect(running.calls.every((call) => call.startsWith('GET'))).toBe(true)
})

test('a replacement Docker restarted in between counts as stopped, while a single failed check does not', async () => {
  let checks = 0
  const restarting = fakeDocker({
    'GET /containers/old-id/json': hostContainer({ Id: 'old-id' }),
    'GET /images/': { Config: oldImageConfig },
    'POST /containers/create?name=spyria-host': { Id: 'new-id' },
  })
  const docker = (async (method: string, path: string, body?: unknown) => {
    if (method === 'GET' && path === '/containers/new-id/json') {
      checks++
      if (checks === 2) throw new DockerError(500, 'Docker is busy')
      return { State: { Running: true }, RestartCount: checks < 4 ? 0 : 1 }
    }
    return restarting.docker(method, path, body)
  }) as Docker
  const replaced = replaceHost({
    docker,
    containerId: 'old-id',
    image: newImage,
    images,
    hostContainer: 'spyria-host',
    sleep: async () => {},
  })
  expect(
    await replaced.then(
      () => 'replaced',
      (error: Error) => error.message,
    ),
  ).toBe('The new host stopped with exit code unknown')
  expect(restarting.calls.at(-1)).toBe('POST /containers/old-id/start')
})

test('a replacement that stops is deleted and the old host gets its name back and runs again', async () => {
  const { calls, replaced } = replacing({ 'GET /containers/new-id/json': { State: { Running: false, ExitCode: 1 } } })
  const error = await replaced.catch((rejection: Error) => rejection)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toBe('The new host stopped with exit code 1')
  expect(calls.filter((call) => !call.startsWith('GET')).slice(-3)).toEqual([
    'DELETE /containers/new-id?force=true',
    'POST /containers/old-id/rename?name=spyria-host',
    'POST /containers/old-id/start',
  ])
})

test('a replacement Docker cannot create leaves the old host running under its own name', async () => {
  const { calls, replaced } = replacing({}, { 'POST /containers/create': 500 })
  expect(
    await replaced.then(
      () => 'replaced',
      () => 'refused',
    ),
  ).toBe('refused')
  expect(calls.at(-2)).toBe('POST /containers/old-id/rename?name=spyria-host')
  expect(calls.at(-1)).toBe('POST /containers/old-id/start')
})

test.each([
  ['another container', { Name: '/spyria-browser' }, 'is not this host'],
  [
    'a host of the Compose file',
    { Config: { Labels: { 'com.docker.compose.project': 'spyria' } } },
    'updated with its Spyria install',
  ],
])('the updater refuses to replace %s and changes nothing', async (_, overrides, reason) => {
  const { calls, replaced } = replacing({ 'GET /containers/old-id/json': { ...hostContainer(), ...overrides } })
  const error = await replaced.catch((rejection: Error) => rejection)
  expect((error as Error).message).toContain(reason)
  expect(calls.every((call) => call.startsWith('GET'))).toBe(true)
})

test('the updater refuses an image other than the published host image by digest', async () => {
  const { docker, calls } = fakeDocker()
  const replaced = replaceHost({
    docker,
    containerId: 'old-id',
    image: `${images}/spyria-host:latest`,
    images,
    hostContainer: 'spyria-host',
  })
  expect(
    await replaced.then(
      () => 'replaced',
      (error: Error) => error.message,
    ),
  ).toContain('spyria-host@sha256')
  expect(calls).toEqual([])
})
