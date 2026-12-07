import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'

type HostInput = { workspaceId: WorkspaceId; hostId: RuntimeHostId }

export type RuntimeCommands = {
  addHost: (input: { workspaceId: WorkspaceId; name: string }) => Promise<{ id: RuntimeHostId; code: string }>
  addMachine: (input: { workspaceId: WorkspaceId }) => Promise<{ id: RuntimeHostId; code: string }>
  renewCode: (input: HostInput) => Promise<string>
  updateHost: (input: HostInput) => Promise<unknown>
  removeHost: (input: HostInput & { deleteRuntimes: boolean }) => Promise<unknown>
  setLocalSessions: (input: { workspaceId: WorkspaceId; isOn: boolean }) => Promise<unknown>
}
