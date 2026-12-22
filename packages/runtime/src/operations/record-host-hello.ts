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
  planRefusalOfPairing,
  type RuntimeHost,
  removalRefusalOf,
  signInsOf,
} from '../domain/runtime-host.ts'

type Dependencies = { transactor: RuntimeTransactor }
type ConnectedHost = { workspaceId: WorkspaceId; hostId: RuntimeHostId }
type Input = Partial<HostDeclaration> & {
  token: string
  system: HostSystem
  hostVersion?: string
  protocolVersion?: number
  heartbeatMilliseconds?: number
  now: number
  beforeOnline?: (host: ConnectedHost, awaitsUpdate: boolean) => void
  updateCommandOf?: (host: RuntimeHost) => string
  minimumProtocol?: number
}
export type HelloOutcome = ConnectedHost | { refusal: HostRefused } | { awaitsUpdate: ConnectedHost }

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
    now,
    beforeOnline,
    updateCommandOf = () => 'the command in Workspace settings',
    minimumProtocol,
  }: Input,
) => {
  const tokenHash = await hashSecret(token)
  return transactor.run(async (unitOfWork): Promise<HelloOutcome> => {
    const { runtimeHosts, runtimes, warmRuntimes, jobs, planLimits } = unitOfWork
    const workspaceId = await runtimeHosts.workspaceOfSecretHash('token', tokenHash)
    if (!workspaceId) throw new HostNotRegistered()
    const plan = await planLimits.lock(workspaceId)
    const host = (await runtimeHosts.findBySecretHash('token', tokenHash))?.host
    if (!host) throw new HostNotRegistered()
    if (host.removedAt !== null) throw removalRefusalOf(host)
    const outcome = helloOutcomeOf(protocolVersion, minimumProtocol)
    const versions = { hostVersion: hostVersion ?? null, protocolVersion }
    if (outcome === 'refused') {
      await runtimeHosts.save({ ...host, ...versions })
      return { refusal: new HostOutOfDate(updateCommandOf(host)) }
    }
    const refusal = declarationRefusalOf(host, personal)
    if (refusal) throw refusal
    const planRefusal = planRefusalOfPairing(host, plan)
    if (planRefusal) return { refusal: planRefusal }
    const connected = { workspaceId: host.workspaceId, hostId: host.id }
    const awaitsUpdate = outcome === 'awaits_update'
    beforeOnline?.(connected, awaitsUpdate)
    const capacity = {
      ...capacityOf(system),
      ...(heartbeatMilliseconds !== undefined && { heartbeatMilliseconds }),
      ...(personal && { personal, ...signInsOf({ signedIn, credentialsChangedAt }, host.capacity?.expiredSignIns) }),
    }
    await runtimeHosts.save({ ...host, status: 'online', ...versions, capacity, lastSeenAt: now })
    if (awaitsUpdate) {
      await runtimes.setHostOnline(host.workspaceId, host.id, false)
      for (const warm of await warmRuntimes.lockOnHost(host.workspaceId, host.id)) await warmRuntimes.delete(warm)
      return { awaitsUpdate: connected }
    }
    await runtimes.setHostOnline(host.workspaceId, host.id, true)
    if (!personal) await jobs.enqueue(host.workspaceId, runtimeJobTypes.warm, {})
    return connected
  })
}
