import { type Docker, DockerError, pullFailureOf } from './docker.ts'

export class HostUpdateRefused extends Error {}

export class HostUpdateFailed extends Error {}

type RestartPolicy = { Name: string; MaximumRetryCount?: number }
type ContainerConfig = {
  Hostname?: string
  Image?: string
  Env?: string[] | null
  Labels?: Record<string, string> | null
  [field: string]: unknown
}
export type InspectedContainer = {
  Id: string
  Name: string
  Image: string
  Config: ContainerConfig
  HostConfig: { NetworkMode?: string; RestartPolicy?: RestartPolicy; [field: string]: unknown }
  NetworkSettings?: { Networks?: Record<string, { Aliases?: string[] | null }> | null }
}
export type InspectedImage = { Config?: ContainerConfig | null }
type NetworkEndpoint = { name: string; aliases: string[] }
type ImagePuller = (repository: string, tag: string) => Promise<void>

const composeProjectLabel = 'com.docker.compose.project'
const pullTimeoutMilliseconds = 10 * 60_000
const networkModesWithoutNetworks = ['host', 'none']

export const replacedContainerOf = (containerName: string) => `${containerName}-replaced`
const hostImageRepositoryOf = (images: string) => `${images}/spyria-host`

const isSameValue = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const ignoringMissing = (error: unknown) => {
  if (!(error instanceof DockerError && error.status === 404)) throw error
}
const isNewerVersion = (candidate: string, current: string) => {
  try {
    return Bun.semver.order(candidate, current) > 0
  } catch {
    return false
  }
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const primaryNetworkOf = (networkMode = 'default') => (networkMode === 'default' ? 'bridge' : networkMode)

export const replacementOf = (container: InspectedContainer, oldImage: InspectedImage, image: string) => {
  const oldImageConfig = oldImage.Config ?? {}
  const oldImageEnvironment = oldImageConfig.Env ?? []
  const oldImageLabels = oldImageConfig.Labels ?? {}
  const ownConfig = Object.fromEntries(
    Object.entries(container.Config).filter(
      ([field, value]) => field !== 'Hostname' && !isSameValue(value, oldImageConfig[field]),
    ),
  )
  const ownNames = [
    container.Id,
    container.Id.slice(0, 12),
    container.Config.Hostname,
    container.Name.replace(/^\//, ''),
  ]
  const networkMode = container.HostConfig.NetworkMode
  const primaryNetwork = primaryNetworkOf(networkMode)
  const networks: NetworkEndpoint[] = networkModesWithoutNetworks.includes(primaryNetwork)
    ? []
    : Object.entries(container.NetworkSettings?.Networks ?? {}).map(([name, endpoint]) => ({
        name,
        aliases: (endpoint.Aliases ?? []).filter((alias) => !ownNames.includes(alias)),
      }))
  const primaryEndpoint = networks.find((network) => network.name === primaryNetwork)
  return {
    body: {
      ...ownConfig,
      Env: (container.Config.Env ?? []).filter((entry) => !oldImageEnvironment.includes(entry)),
      Labels: Object.fromEntries(
        Object.entries(container.Config.Labels ?? {}).filter(([name, value]) => oldImageLabels[name] !== value),
      ),
      Image: image,
      HostConfig: container.HostConfig,
      ...(primaryEndpoint?.aliases.length && {
        NetworkingConfig: { EndpointsConfig: { [primaryNetwork]: { Aliases: primaryEndpoint.aliases } } },
      }),
    },
    extraNetworks: networks.filter((network) => network.name !== primaryNetwork),
  }
}

const assertCanReplace = (container: InspectedContainer, ownHostname: string) => {
  if (container.Config.Labels?.[composeProjectLabel])
    throw new HostUpdateRefused('This host is managed by Docker Compose: update it with spyria upgrade')
  if (container.Config.Hostname !== ownHostname)
    throw new HostUpdateRefused(
      `This host does not run in the container ${container.Name.replace(/^\//, '')}: update it with the command in Spyria`,
    )
}

export const pullerOf =
  (docker: Docker): ImagePuller =>
  async (repository, tag) => {
    const progress = await docker<string>(
      'POST',
      `/images/create?fromImage=${encodeURIComponent(repository)}&tag=${encodeURIComponent(tag)}`,
      undefined,
      pullTimeoutMilliseconds,
    )
    const failure = pullFailureOf(progress)
    if (failure) throw new HostUpdateFailed(`Pulling the host image ${tag} failed: ${failure}`)
  }

export const removeReplacedContainer = async (docker: Docker, containerName: string, ownHostname: string) => {
  const replaced = await docker<InspectedContainer>(
    'GET',
    `/containers/${replacedContainerOf(containerName)}/json`,
  ).catch(ignoringMissing)
  if (!replaced || replaced.Config.Hostname === ownHostname) return false
  await docker('DELETE', `/containers/${replaced.Id}?force=true`).catch(ignoringMissing)
  return true
}

const swapContainer = async (
  docker: Docker,
  container: InspectedContainer,
  containerName: string,
  replacement: ReturnType<typeof replacementOf>,
) => {
  const restartPolicy = container.HostConfig.RestartPolicy ?? { Name: 'no' }
  let isRenamed = false
  let newContainerId: string | undefined
  const rollBack = async () => {
    if (newContainerId) await docker('DELETE', `/containers/${newContainerId}?force=true`).catch(ignoringMissing)
    if (isRenamed) await docker('POST', `/containers/${container.Id}/rename?name=${encodeURIComponent(containerName)}`)
    await docker('POST', `/containers/${container.Id}/update`, { RestartPolicy: restartPolicy })
  }
  try {
    await removeReplacedContainer(docker, containerName, container.Config.Hostname ?? '')
    await docker(
      'POST',
      `/containers/${container.Id}/rename?name=${encodeURIComponent(replacedContainerOf(containerName))}`,
    )
    isRenamed = true
    await docker('POST', `/containers/${container.Id}/update`, { RestartPolicy: { Name: 'no' } })
    newContainerId = (
      await docker<{ Id: string }>(
        'POST',
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        replacement.body,
      )
    ).Id
    for (const network of replacement.extraNetworks)
      await docker('POST', `/networks/${encodeURIComponent(network.name)}/connect`, {
        Container: newContainerId,
        EndpointConfig: { Aliases: network.aliases },
      })
    await docker('POST', `/containers/${newContainerId}/start`)
  } catch (error) {
    const rollBackFailure = await rollBack().then(
      () => '',
      (rollBackError) => `, and putting the old container back failed: ${messageOf(rollBackError)}`,
    )
    throw new HostUpdateFailed(`Starting the updated host failed: ${messageOf(error)}${rollBackFailure}`)
  }
  return { rollBack }
}

export const replaceContainer = async ({
  docker,
  containerName,
  images,
  version,
  runningVersion,
  ownHostname,
  pull,
}: {
  docker: Docker
  containerName: string
  images: string | undefined
  version: string
  runningVersion: string
  ownHostname: string
  pull: ImagePuller
}) => {
  if (!images) throw new HostUpdateRefused('This host runs a local image: update it with the command in Spyria')
  const container = await docker<InspectedContainer>('GET', `/containers/${containerName}/json`)
  assertCanReplace(container, ownHostname)
  if (version === runningVersion) return undefined
  if (!isNewerVersion(version, runningVersion))
    throw new HostUpdateRefused(`This host runs ${runningVersion}, which is not older than ${version}`)
  const repository = hostImageRepositoryOf(images)
  await pull(repository, version)
  const oldImage = await docker<InspectedImage>('GET', `/images/${container.Image}/json`)
  return swapContainer(docker, container, containerName, replacementOf(container, oldImage, `${repository}:${version}`))
}
