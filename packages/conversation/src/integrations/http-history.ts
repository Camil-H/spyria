import { refusalOf, type WorkspaceId } from '@spyria/kernel'
import { type HistorySetting, historyPath } from '../domain/history.ts'

type PostAsMember = (workspaceId: WorkspaceId, path: string, body?: BodyInit) => Promise<Response>
type GetAsMember = (workspaceId: WorkspaceId, path: string) => Promise<Response>

const settingOf = async (response: Response) => {
  if (!response.ok) throw refusalOf(response.status, await response.json().catch(() => ({})))
  return (await response.json()) as HistorySetting
}

export const createHttpHistoryCommands = (postAsMember: PostAsMember, getAsMember: GetAsMember) => ({
  readHistoryPeriod: async ({ workspaceId }: { workspaceId: WorkspaceId }) =>
    settingOf(await getAsMember(workspaceId, historyPath)),
  saveHistoryPeriod: async ({ workspaceId, periodDays }: { workspaceId: WorkspaceId; periodDays: number | null }) =>
    settingOf(await postAsMember(workspaceId, historyPath, JSON.stringify({ periodDays }))),
})
