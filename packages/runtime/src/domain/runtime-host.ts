import {
  type MemberId,
  type RuntimeHostId,
  requirePermissionIn,
  type WorkspaceId,
  type WorkspacePermission,
} from '@spyria/kernel'
import {
  HostNotFound,
  HostNotOnPlan,
  HostRemoved,
  HostRemovedWithRuntimes,
  PairedAsMachine,
  PairedAsWorkspaceHost,
  RuntimeHostsNotOnPlan,
} from './errors.ts'
import type { MachineDesiredState, MachineSize, MachineState } from './machine.ts'

export type HostSystem = {
  cpus: number
  memoryBytes: number
  dockerVersion: string
  rootless: boolean
  cgroupDriver: string
  limitsEnforced: boolean
}

export type HostDeclaration = { personal: boolean; signedIn: string[]; credentialsChangedAt?: Record<string, number> }
type HostCapacity = HostSystem &
  Partial<HostDeclaration> & {
    cap: number
    memoryFreeBytes?: number
    expiredSignIns?: Record<string, number>
    heartbeatMilliseconds?: number
  }

export type RuntimeHost = Readonly<{
  workspaceId: WorkspaceId
  id: RuntimeHostId
  name: string
  status: 'waiting' | 'online' | 'offline' | 'expired'
  claimExpiresAt: number | null
  capacity: HostCapacity | null
  runningRuntimes: number
  hostVersion: string | null
  protocolVersion: number
  lastSeenAt: number | null
  offlineAt: number | null
  createdBy: MemberId
  ownerId: MemberId | null
  createdAt: number
  removedAt: number | null
  deleteRuntimesOnRemoval: boolean
  machineState: MachineState | null
  machineDesiredState: MachineDesiredState | null
  machineSize: MachineSize | null
  machinePendingSize: MachineSize | null
  idleStopMinutes: number | null
  machineFailure: string | null
  machineStateChangedAt: number | null
}>

export const waitingHostOf = (
  host: Pick<RuntimeHost, 'workspaceId' | 'id' | 'name' | 'claimExpiresAt' | 'createdBy' | 'ownerId' | 'createdAt'>,
): RuntimeHost => ({
  ...host,
  status: 'waiting',
  capacity: null,
  runningRuntimes: 0,
  hostVersion: null,
  protocolVersion: 0,
  lastSeenAt: null,
  offlineAt: null,
  removedAt: null,
  deleteRuntimesOnRemoval: false,
  machineState: null,
  machineDesiredState: null,
  machineSize: null,
  machinePendingSize: null,
  idleStopMinutes: null,
  machineFailure: null,
  machineStateChangedAt: null,
})

const gibibyte = 1024 ** 3
const reservedMemoryBytes = 2 * gibibyte

export const capacityOf = (system: HostSystem): HostCapacity => ({
  ...system,
  cap: Math.max(1, Math.floor((system.memoryBytes - reservedMemoryBytes) / gibibyte)),
})

const defaultHeartbeatMilliseconds = 30_000
const missedHeartbeatsBeforeStale = 3

export const isHostStale = (host: Pick<RuntimeHost, 'status' | 'lastSeenAt' | 'capacity'>, now: number) =>
  host.status === 'online' &&
  now - (host.lastSeenAt ?? 0) >
    missedHeartbeatsBeforeStale * (host.capacity?.heartbeatMilliseconds ?? defaultHeartbeatMilliseconds)

export const assertNotRemoved = (host: RuntimeHost) => {
  if (host.removedAt !== null) throw new HostNotFound(host.id)
  return host
}

export const removalRefusalOf = (host: Pick<RuntimeHost, 'deleteRuntimesOnRemoval'>) =>
  host.deleteRuntimesOnRemoval ? new HostRemovedWithRuntimes() : new HostRemoved()

export const canRenewClaim = (host: RuntimeHost) =>
  host.machineState === null &&
  (host.status === 'waiting' || host.status === 'expired' || (host.ownerId !== null && host.status === 'offline'))

export const assertCanManage = (host: RuntimeHost, memberId: MemberId, permissions: readonly WorkspacePermission[]) => {
  if (host.ownerId === null) requirePermissionIn(permissions, 'runtimes.manage')
  else if (host.ownerId !== memberId) throw new HostNotFound(host.id)
  return host
}

export const declarationRefusalOf = (host: RuntimeHost, personal: boolean) => {
  if (host.ownerId !== null && !personal) return new PairedAsMachine()
  if (host.ownerId === null && personal) return new PairedAsWorkspaceHost()
  return undefined
}

export const signInsOf = (
  { signedIn = [], credentialsChangedAt = {} }: Partial<HostDeclaration>,
  expired: Record<string, number> = {},
) => {
  const expiredSignIns = Object.fromEntries(
    Object.entries(expired).filter(([tool, changedAt]) => credentialsChangedAt[tool] === changedAt),
  )
  return { signedIn: signedIn.filter((tool) => !(tool in expiredSignIns)), credentialsChangedAt, expiredSignIns }
}

export const withExpiredSignIn = (capacity: HostCapacity, tool: string): HostCapacity => ({
  ...capacity,
  signedIn: capacity.signedIn?.filter((signedInTool) => signedInTool !== tool),
  expiredSignIns: { ...capacity.expiredSignIns, [tool]: capacity.credentialsChangedAt?.[tool] ?? 0 },
})

export type RuntimeHostLimits = Readonly<{ runtimeHosts: boolean }>

export const requireRuntimeHostsOnPlan = (limits: RuntimeHostLimits) => {
  if (!limits.runtimeHosts) throw new RuntimeHostsNotOnPlan()
}

export const planRefusalOfPairing = (host: Pick<RuntimeHost, 'ownerId'>, limits: RuntimeHostLimits) =>
  host.ownerId === null && !limits.runtimeHosts ? new HostNotOnPlan() : undefined
