import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { MachinePowerState, MachineSize } from '../domain/machine.ts'

export type { MachinePowerState, MachineSize }

export type MachineRequest = {
  workspaceId: WorkspaceId
  hostId: RuntimeHostId
  size: MachineSize
  claimUrl: string
  createKey: string
}

export type MachineCloud = {
  create(request: MachineRequest): Promise<void>
  start(hostId: RuntimeHostId): Promise<void>
  stop(hostId: RuntimeHostId): Promise<void>
  resize(hostId: RuntimeHostId, size: MachineSize): Promise<void>
  remove(hostId: RuntimeHostId): Promise<void>
  stateOf(hostId: RuntimeHostId): Promise<MachinePowerState>
}

export type CreatedHostSettings = {
  machineCloud?: MachineCloud
  createdHostLimit: number
  origin: string
  pollMilliseconds?: number
  claimCodeOf(host: { workspaceId: WorkspaceId; hostId: RuntimeHostId }): Promise<string>
}
