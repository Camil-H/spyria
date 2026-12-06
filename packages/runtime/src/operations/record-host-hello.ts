import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { hashSecret } from '../domain/claim.ts'
import { HostNotRegistered, HostOutOfDate, type HostRefused } from '../domain/errors.ts'
import { helloOutcomeOf } from '../domain/host-version.ts'
import { runtimeJobTypes } from '../domain/runtime.ts'
import {
  capacityOf,
  declarationRefusalOf,
  type HostDeclaration,
  type HostSystem,
  type RuntimeHost,
  removalRefusalOf,
  signInsOf,
} from '../domain/runtime-host.ts'
import { takeHostOffline } from './mark-host-offline.ts'

type Dependencies = { transactor: RuntimeTransactor }
type ConnectedHost = { workspaceId: WorkspaceId; hostId: RuntimeHostId }
type Input = Partial<HostDeclaration> & {
  token: string
  system: HostSystem
  hostVersion?: string
  protocolVersion?: number
  heartbeatMilliseconds?: number
  updatesItself?: boolean
  now: number
  beforeConnected?: (host: ConnectedHost, isOutdated: boolean) => void
  updateCommandOf?: (host: RuntimeHost) => string
  minimumProtocol?: number
}
export type HelloOutcome = ConnectedHost | { refusal: HostRefused } | { outdated: ConnectedHost }

export const recordHostHello = async (
  { transactor }: Dependencies,
  {
    token,
    system,
    personal = false,
    signedIn,
    credentialsChangedAt,
    hostVersion,
    protocolVersion = 0,
    heartbeatMilliseconds,
    updatesItself = false,
    now,
    beforeConnected,
    updateCommandOf = () => 'the command in Workspace settings',
    minimumProtocol,
  }: Input,
) => {
  const tokenHash = await hashSecret(token)
  return transactor.run(async (unitOfWork): Promise<HelloOutcome> => {
    const { runtimeHosts, runtimes, jobs } = unitOfWork
    const host = (await runtimeHosts.findBySecretHash('token', tokenHash))?.host
    if (!host) throw new HostNotRegistered()
    if (host.removedAt !== null) throw removalRefusalOf(host)
    const outcome = helloOutcomeOf({ protocolVersion, updatesItself }, minimumProtocol)
    const versions = { hostVersion: hostVersion ?? null, protocolVersion }
    if (outcome === 'refused') {
      await runtimeHosts.save({ ...host, ...versions })
      return { refusal: new HostOutOfDate(updateCommandOf(host)) }
    }
    const refusal = declarationRefusalOf(host, personal)
    if (refusal) throw refusal
    const connected = { workspaceId: host.workspaceId, hostId: host.id }
    beforeConnected?.(connected, outcome === 'outdated')
    const capacity = {
      ...capacityOf(system),
      updatesItself,
      ...(heartbeatMilliseconds !== undefined && { heartbeatMilliseconds }),
      ...(personal && { personal, ...signInsOf({ signedIn, credentialsChangedAt }, host.capacity?.expiredSignIns) }),
    }
    if (outcome === 'outdated') {
      await takeHostOffline(unitOfWork, host)
      await runtimeHosts.save({ ...host, status: 'offline', ...versions, capacity, lastSeenAt: now })
      return { outdated: connected }
    }
    await runtimeHosts.save({ ...host, status: 'online', ...versions, capacity, lastSeenAt: now })
    await runtimes.setHostOnline(host.workspaceId, host.id, true)
    if (!personal) await jobs.enqueue(host.workspaceId, runtimeJobTypes.warm, {})
    return connected
  })
}
