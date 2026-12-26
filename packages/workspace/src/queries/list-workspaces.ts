import type { Snapshot } from '@spyria/db'
import type { MemberId, WorkspaceId } from '@spyria/kernel'

export const listWorkspaces = (memberId: MemberId) => (snapshot: Snapshot) => {
  const workspaceIds = new Set<WorkspaceId>()
  for (const membership of snapshot.memberships)
    if (membership.memberId === memberId && membership.removedAt === null) workspaceIds.add(membership.workspaceId)
  const syncedIds = new Set(snapshot.workspaces.map((workspace) => workspace.id))
  const accountOrder = snapshot.accountWorkspaces.map((workspace) => workspace.id)
  const positionOf = (workspaceId: WorkspaceId) => {
    const position = accountOrder.indexOf(workspaceId)
    return position === -1 ? accountOrder.length : position
  }
  return [
    ...snapshot.workspaces.filter((workspace) => workspaceIds.has(workspace.id)).map(({ id, name }) => ({ id, name })),
    ...snapshot.accountWorkspaces.filter((workspace) => !syncedIds.has(workspace.id)),
  ].toSorted((first, second) => positionOf(first.id) - positionOf(second.id))
}
