import { type Docker, DockerError } from './docker.ts'

type ImageConfig = {
  Env?: string[] | null
  Labels?: Record<string, string> | null
  [field: string]: unknown
}
type Endpoint = { Aliases?: string[] | null }
export type HostContainer = {
  Id: string
  Name: string
  Image: string
  Config: ImageConfig & { Hostname?: string; Image?: string }
  HostConfig: Record<string, unknown> & { NetworkMode?: string; GroupAdd?: string[] | null }
  NetworkSettings?: { Networks?: Record<string, Endpoint> | null }
  Mounts?: { Type: string; Source: string; Destination: string }[] | null
  State?: { Running?: boolean; Restarting?: boolean; ExitCode?: number; Health?: { Status?: string } }
  RestartCount?: number
}

const digestPattern = /^sha256:[a-f0-9]{64}$/
const composeProjectLabel = 'com.docker.compose.project'
const forwardedVariables = ['SPYRIA_DEPLOYMENT', 'DOCKER_SOCKET', 'OTEL_EXPORTER_OTLP_ENDPOINT']
export const replaceArgument = 'replace'
export const updaterNameOf = (hostContainer: string) => `${hostContainer}-update`
export const previousNameOf = (hostContainer: string) => `${hostContainer}-previous`
const settleMilliseconds = 30_000
const settleCheckMilliseconds = 1000

export class HostUpdateRefused extends Error {
  constructor(reason: string) {
    super(`refused: ${reason}`)
  }
}

const publishedHostImageOf = (images: string) => `${images}/spyria-host`
export const isAcceptedHostImage = (image: string, images?: string) =>
  images !== undefined &&
  image.startsWith(`${publishedHostImageOf(images)}@`) &&
  digestPattern.test(image.slice(publishedHostImageOf(images).length + 1))
export const hostImageRefusalOf = (images?: string) =>
  images
    ? `host image other than ${publishedHostImageOf(images)}@sha256:<digest>`
    : 'host update on a host built without published images'

export const isUpdatedWithInstall = (container: Pick<HostContainer, 'Config'>) =>
  Boolean(container.Config?.Labels?.[composeProjectLabel])

export const canReplaceItself = (
  container: Pick<HostContainer, 'Name' | 'Config' | 'Mounts'>,
  { dockerSocket, hostContainer }: { dockerSocket: string; hostContainer: string },
) =>
  container.Name === `/${hostContainer}` &&
  !isUpdatedWithInstall(container) &&
  Boolean(container.Mounts?.some((mount) => mount.Destination === dockerSocket))

const isSame = (first: unknown, second: unknown) => JSON.stringify(first ?? null) === JSON.stringify(second ?? null)

export const replacementBodyOf = (
  container: HostContainer,
  oldImage: ImageConfig,
  image: string,
): Record<string, unknown> => {
  const { Hostname, Image: _image, Env, Labels, ...config } = container.Config
  const imageEnv = new Set(oldImage.Env ?? [])
  const imageLabels = oldImage.Labels ?? {}
  return {
    ...Object.fromEntries(Object.entries(config).filter(([field, value]) => !isSame(value, oldImage[field]))),
    ...(Hostname && !container.Id.startsWith(Hostname) && { Hostname }),
    Image: image,
    Env: (Env ?? []).filter((variable) => !imageEnv.has(variable)),
    Labels: Object.fromEntries(Object.entries(Labels ?? {}).filter(([name, value]) => imageLabels[name] !== value)),
    HostConfig: container.HostConfig,
  }
}

const unconnectableNetworks = ['host', 'none']
const mainNetworkOf = ({ HostConfig }: HostContainer) =>
  HostConfig.NetworkMode === 'default' ? 'bridge' : HostConfig.NetworkMode

export const extraNetworksOf = (container: HostContainer) =>
  Object.entries(container.NetworkSettings?.Networks ?? {})
    .filter(([network]) => network !== mainNetworkOf(container) && !unconnectableNetworks.includes(network))
    .map(([network, endpoint]) => ({
      network,
      aliases: (endpoint.Aliases ?? []).filter((alias) => !container.Id.startsWith(alias)),
    }))

export const updaterBodyOf = (container: HostContainer, image: string, dockerSocket: string) => {
  const socket = container.Mounts?.find((mount) => mount.Destination === dockerSocket)
  if (!socket) throw new HostUpdateRefused('this host does not mount the Docker socket')
  return {
    Image: image,
    Cmd: [replaceArgument, container.Id, image],
    ...(typeof container.Config.User === 'string' && container.Config.User && { User: container.Config.User }),
    Env: (container.Config.Env ?? []).filter((variable) =>
      forwardedVariables.some((name) => variable.startsWith(`${name}=`)),
    ),
    Labels: { 'spyria.managed': '1' },
    HostConfig: {
      Binds: [`${socket.Source}:${socket.Destination}`],
      GroupAdd: container.HostConfig.GroupAdd ?? [],
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      ReadonlyRootfs: true,
      RestartPolicy: { Name: 'no' },
    },
  }
}

const ignoringMissing = (error: unknown) => {
  if (!(error instanceof DockerError) || error.status !== 404) throw error
}
const containerOf = (docker: Docker, name: string) =>
  docker<HostContainer>('GET', `/containers/${name}/json`).catch((error) => {
    ignoringMissing(error)
    return undefined
  })
const removeIfStopped = async (docker: Docker, name: string, refusal: string) => {
  const container = await containerOf(docker, name)
  if (container?.State?.Running) throw new HostUpdateRefused(refusal)
  if (container) await docker('DELETE', `/containers/${name}?force=true`).catch(ignoringMissing)
}

export const startHostUpdate = async ({
  docker,
  selfContainerId,
  hostContainer,
  image,
  dockerSocket,
  pull,
}: {
  docker: Docker
  selfContainerId?: string
  hostContainer: string
  image: string
  dockerSocket: string
  pull: (image: string) => Promise<void>
}) => {
  if (!selfContainerId) throw new HostUpdateRefused('this host does not run in a container')
  const self = await docker<HostContainer>('GET', `/containers/${selfContainerId}/json`)
  if (isUpdatedWithInstall(self)) throw new HostUpdateRefused('this host is updated with its Spyria install')
  if (!canReplaceItself(self, { dockerSocket, hostContainer }))
    throw new HostUpdateRefused(`this host is not the container ${hostContainer} with the Docker socket`)
  const body = updaterBodyOf(self, image, dockerSocket)
  const updater = updaterNameOf(hostContainer)
  const alreadyRunning = 'an update of this host is already running'
  await removeIfStopped(docker, updater, alreadyRunning)
  await pull(image)
  await removeIfStopped(docker, updater, alreadyRunning)
  await docker('POST', `/containers/create?name=${updater}`, body)
  await docker('POST', `/containers/${updater}/start`)
}

const maximumMissedChecks = 2
const staysRunning = async (docker: Docker, containerId: string, sleep: (milliseconds: number) => Promise<void>) => {
  const startedRestarts = (await docker<HostContainer>('GET', `/containers/${containerId}/json`)).RestartCount ?? 0
  let missedChecks = 0
  for (let waited = 0; waited < settleMilliseconds; waited += settleCheckMilliseconds) {
    await sleep(settleCheckMilliseconds)
    const container = await docker<HostContainer>('GET', `/containers/${containerId}/json`).catch((error) => {
      if (++missedChecks > maximumMissedChecks) throw error
      return undefined
    })
    if (!container) continue
    const { State, RestartCount = 0 } = container
    if (!State?.Running || State.Restarting || RestartCount > startedRestarts)
      throw new Error(`The new host stopped with exit code ${State?.ExitCode ?? 'unknown'}`)
    if (State.Health?.Status === 'unhealthy') throw new Error('The new host is unhealthy')
  }
}

export const replaceHost = async ({
  docker,
  containerId,
  image,
  images,
  hostContainer,
  sleep = Bun.sleep,
}: {
  docker: Docker
  containerId: string
  image: string
  images?: string
  hostContainer: string
  sleep?: (milliseconds: number) => Promise<void>
}) => {
  if (!isAcceptedHostImage(image, images)) throw new HostUpdateRefused(hostImageRefusalOf(images))
  const old = await docker<HostContainer>('GET', `/containers/${containerId}/json`)
  if (old.Name !== `/${hostContainer}`) throw new HostUpdateRefused(`${old.Name.slice(1)} is not this host`)
  if (isUpdatedWithInstall(old)) throw new HostUpdateRefused('this host is updated with its Spyria install')
  const oldImage = (await docker<{ Config?: ImageConfig }>('GET', `/images/${old.Image}/json`)).Config ?? {}
  const previous = previousNameOf(hostContainer)
  await removeIfStopped(docker, previous, `${previous} still runs`)
  let isRenamed = false
  let replacementId: string | undefined
  try {
    await docker('POST', `/containers/${old.Id}/stop?t=10`)
    await docker('POST', `/containers/${old.Id}/rename?name=${previous}`)
    isRenamed = true
    replacementId = (
      await docker<{ Id: string }>(
        'POST',
        `/containers/create?name=${hostContainer}`,
        replacementBodyOf(old, oldImage, image),
      )
    ).Id
    for (const { network, aliases } of extraNetworksOf(old))
      await docker('POST', `/networks/${network}/connect`, {
        Container: replacementId,
        EndpointConfig: { Aliases: aliases },
      })
    await docker('POST', `/containers/${replacementId}/start`)
    await staysRunning(docker, replacementId, sleep)
  } catch (error) {
    if (replacementId) await docker('DELETE', `/containers/${replacementId}?force=true`).catch(ignoringMissing)
    if (isRenamed) await docker('POST', `/containers/${old.Id}/rename?name=${hostContainer}`)
    await docker('POST', `/containers/${old.Id}/start`)
    throw error
  }
  await docker('DELETE', `/containers/${old.Id}?force=true`)
}
