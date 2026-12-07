import { type ChatRow, chatPermissionsIn, participantIn, type Snapshot } from '@spyria/db'
import { type ChatId, can, isExternalGuestRole, type MemberId, type ProjectId, type WorkspaceId } from '@spyria/kernel'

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
  canOrganizeProjects: boolean
}>

const sidebarPositionOf = (chat: ChatSummaryRow) => chat.sidebarPosition ?? Number.MAX_SAFE_INTEGER
const inSidebarOrder = (chats: ChatSummaryRow[] = []) =>
  chats.toSorted((first, second) => sidebarPositionOf(first) - sidebarPositionOf(second))

export const getSidebar =
  (workspaceId: WorkspaceId, viewerId: MemberId) =>
  (snapshot: Snapshot): Sidebar => {
    const permissionsOf = chatPermissionsIn(snapshot, workspaceId, viewerId)
    const participantOf = participantIn(snapshot, workspaceId, viewerId)
    const chatsByProjectId = new Map<ProjectId | null, ChatSummaryRow[]>()
    for (const chat of snapshot.chats) {
      const participant = participantOf(chat)
      if (chat.workspaceId !== workspaceId || chat.archived || !participant) continue
      const projectChats = chatsByProjectId.get(chat.projectId) ?? []
      projectChats.push({
        id: chat.id,
        name: chat.name,
        type: chat.type,
        visibility: chat.visibility,
        canAdmin: can(permissionsOf(chat), 'chat.admin'),
        canLeave: chat.ownerId !== viewerId,
        sidebarPosition: participant.sidebarPosition,
      })
      chatsByProjectId.set(chat.projectId, projectChats)
    }
    return {
      projects: snapshot.projects
        .filter((project) => project.workspaceId === workspaceId && !project.archived)
        .map(({ id, name }) => ({ id, name, chats: inSidebarOrder(chatsByProjectId.get(id)) })),
      looseChats: inSidebarOrder(chatsByProjectId.get(null)),
      canOrganizeProjects: !snapshot.memberships.some(
        (membership) =>
          membership.workspaceId === workspaceId &&
          membership.memberId === viewerId &&
          isExternalGuestRole(membership.role),
      ),
    }
  }
