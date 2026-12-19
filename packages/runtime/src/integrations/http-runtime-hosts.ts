import { type RuntimeHostId, refusalOf, type WorkspaceId } from '@spyria/kernel'
import type { CreatedHostHours, MachineSize } from '../domain/created-host.ts'

export const runtimeHostsPath = '/api/runtime-hosts'
export const createdHostsPath = `${runtimeHostsPath}/created`

type PostAsMember = (workspaceId: WorkspaceId, path: string, body?: string) => Promise<Response>
type FetchAsMember = (workspaceId: WorkspaceId, path: string) => Promise<Response>
type CreatedHostInput = { workspaceId: WorkspaceId; name: string; size: MachineSize; idleStopMinutes: number | null }

const resultOf = async <Result = { id: RuntimeHostId; code: string }>(response: Response) => {
  if (response.ok) return (await response.json()) as Result
  throw refusalOf(response.status, await response.json().catch(() => ({})))
}

export const createHttpRuntimeHostCommands = (postAsMember: PostAsMember, fetchAsMember: FetchAsMember) => ({
  createHost: async ({ workspaceId, ...choices }: CreatedHostInput) =>
    resultOf<{ id: RuntimeHostId }>(await postAsMember(workspaceId, createdHostsPath, JSON.stringify(choices))),
  machineHours: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
    (await resultOf<{ hours: CreatedHostHours }>(await fetchAsMember(workspaceId, `${createdHostsPath}/hours`))).hours,
  addHost: async ({ workspaceId, name }: { workspaceId: WorkspaceId; name: string }) =>
    resultOf(await postAsMember(workspaceId, runtimeHostsPath, JSON.stringify({ name }))),
  addMachine: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
    resultOf(await postAsMember(workspaceId, runtimeHostsPath, JSON.stringify({ personal: true }))),
  renewCode: async ({ workspaceId, hostId }: { workspaceId: WorkspaceId; hostId: RuntimeHostId }) =>
    (await resultOf(await postAsMember(workspaceId, `${runtimeHostsPath}/${hostId}/code`))).code,
  updateHost: async ({ workspaceId, hostId }: { workspaceId: WorkspaceId; hostId: RuntimeHostId }) => {
    const response = await postAsMember(workspaceId, `${runtimeHostsPath}/${hostId}/update`)
    if (!response.ok) throw refusalOf(response.status, await response.json().catch(() => ({})))
  },
})
