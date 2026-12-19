import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { MachineSize } from '../domain/created-host.ts'

export type { MachineSize }

export type MachineRequest = {
  workspaceId: WorkspaceId
  hostId: RuntimeHostId
  size: MachineSize
  claimUrl: string
  createKey: string
}

export type MachinePowerState = 'running' | 'stopped' | 'changing' | 'missing'

export type MachineCloud = {
  create(request: MachineRequest): Promise<{ machineId: string }>
  start(machineId: string): Promise<void>
  stop(machineId: string): Promise<void>
  resize(machineId: string, size: MachineSize): Promise<void>
  remove(machineId: string): Promise<void>
  stateOf(machineId: string): Promise<MachinePowerState>
}

export type CreatedHostSettings = {
  machineCloud?: MachineCloud
  createdHostLimit: number
  origin: string
  pollMilliseconds?: number
  claimCodeOf(host: { workspaceId: WorkspaceId; hostId: RuntimeHostId }): Promise<string>
}
