import { type ChatRow, chatPermissionsIn, chatTitleIn, participantIn, type Snapshot } from '@spyria/db'
import { type ChatId, can, isDirectChat, type MemberId, type ProjectId, type WorkspaceId } from '@spyria/kernel'

type ChatSummaryRow = Readonly<{
  id: ChatId
  name: string
  type: ChatRow['type']
  visibility: ChatRow['visibility']
  canAdmin: boolean
  canLeave: boolean
  sidebarPosition: number | null
}>
export type Sidebar = Readonly<{
  projects: readonly Readonly<{ id: ProjectId; name: string; chats: readonly ChatSummaryRow[] }>[]
  looseChats: readonly ChatSummaryRow[]
  directChats: readonly ChatSummaryRow[]
}>

const sidebarPositionOf = (chat: ChatSummaryRow) => chat.sidebarPosition ?? Number.MAX_SAFE_INTEGER
const inSidebarOrder = (chats: ChatSummaryRow[] = []) =>
  chats.toSorted((first, second) => sidebarPositionOf(first) - sidebarPositionOf(second))

export const getSidebar =
  (workspaceId: WorkspaceId, viewerId: MemberId) =>
  (snapshot: Snapshot): Sidebar => {
    const permissionsOf = chatPermissionsIn(snapshot, workspaceId, viewerId)
    const participantOf = participantIn(snapshot, workspaceId, viewerId)
    const titleOf = chatTitleIn(snapshot, workspaceId, viewerId)
    const chatsByProjectId = new Map<ProjectId | null, ChatSummaryRow[]>()
    const directChats: ChatSummaryRow[] = []
    for (const chat of snapshot.chats) {
      const participant = participantOf(chat)
      if (chat.workspaceId !== workspaceId || chat.archived || !participant) continue
      const summary = {
        id: chat.id,
        name: titleOf(chat),
        type: chat.type,
        visibility: chat.visibility,
        canAdmin: can(permissionsOf(chat), 'chat.admin'),
        canLeave: chat.ownerId !== viewerId,
        sidebarPosition: participant.sidebarPosition,
      }
      if (isDirectChat(chat)) {
        directChats.push(summary)
        continue
      }
      const projectChats = chatsByProjectId.get(participant.projectId) ?? []
      projectChats.push(summary)
      chatsByProjectId.set(participant.projectId, projectChats)
    }
    return {
      projects: snapshot.projects
        .filter((project) => project.workspaceId === workspaceId && project.ownerId === viewerId && !project.archived)
        .map(({ id, name }) => ({ id, name, chats: inSidebarOrder(chatsByProjectId.get(id)) })),
      looseChats: inSidebarOrder(chatsByProjectId.get(null)),
      directChats: inSidebarOrder(directChats),
    }
  }
