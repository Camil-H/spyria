import { refusalOf, type WorkspaceId } from '@spyria/kernel'
import type { SpyriaVersionView } from '../domain/spyria-version.ts'

export const spyriaVersionPath = '/api/spyria-version'
export const spyriaUpgradePath = '/api/spyria-version/upgrade'

type PostAsMember = (workspaceId: WorkspaceId, path: string, body?: string) => Promise<Response>
type GetAsMember = (workspaceId: WorkspaceId, path: string) => Promise<Response>

const refusedUnlessOk = async (response: Response) => {
  if (response.ok) return response
  throw refusalOf(response.status, await response.json().catch(() => ({})))
}

export const createHttpSpyriaVersionCommands = (postAsMember: PostAsMember, getAsMember: GetAsMember) => ({
  readSpyriaVersion: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
    (await (await refusedUnlessOk(await getAsMember(workspaceId, spyriaVersionPath))).json()) as SpyriaVersionView,
  upgradeSpyria: async ({ workspaceId, version }: { workspaceId: WorkspaceId; version: string }) => {
    await refusedUnlessOk(await postAsMember(workspaceId, spyriaUpgradePath, JSON.stringify({ version })))
  },
})
