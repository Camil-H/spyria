import { noLimits, type WorkspaceId } from '@spyria/kernel'
import type { Snapshot } from './schema.ts'

export const planLimitsIn = (workspaceId: WorkspaceId) => (snapshot: Snapshot) =>
  snapshot.workspaces.find((workspace) => workspace.id === workspaceId)?.planLimits ?? noLimits
