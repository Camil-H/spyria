import { refusalOf, type WorkspaceId } from '@spyria/kernel'

export type PostAsMember = (workspaceId: WorkspaceId, path: string, body?: string) => Promise<Response>
export type GetAsMember = (workspaceId: WorkspaceId, path: string) => Promise<Response>

export const bodyOf = async <Body extends object>(response: Response) => {
  const body = (await response.json().catch(() => ({}))) as Body & { error?: string; message?: string }
  if (!response.ok) throw refusalOf(response.status, body)
  return body
}
