import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import type { CreatedHostHours, MachineSize } from '../domain/created-host.ts'

type HostInput = { workspaceId: WorkspaceId; hostId: RuntimeHostId }

export type RuntimeCommands = {
  addHost: (input: { workspaceId: WorkspaceId; name: string }) => Promise<{ id: RuntimeHostId; code: string }>
  addMachine: (input: { workspaceId: WorkspaceId }) => Promise<{ id: RuntimeHostId; code: string }>
  renewCode: (input: HostInput) => Promise<string>
  updateHost: (input: HostInput) => Promise<unknown>
  removeHost: (input: HostInput & { deleteRuntimes: boolean }) => Promise<unknown>
  setLocalSessions: (input: { workspaceId: WorkspaceId; isOn: boolean }) => Promise<unknown>
  createHost: (input: CreatedHostChoices & { workspaceId: WorkspaceId; name: string }) => Promise<{ id: RuntimeHostId }>
  machineHours: (input: { workspaceId: WorkspaceId }) => Promise<CreatedHostHours>
  editCreatedHost: (input: HostInput & CreatedHostChoices) => Promise<unknown>
  startCreatedHost: (input: HostInput) => Promise<unknown>
  restartCreatedHost: (input: HostInput) => Promise<unknown>
}

export type CreatedHostChoices = { size: MachineSize; idleStopMinutes: number | null }
