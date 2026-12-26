import type { MemberId, WorkspaceId } from '@spyria/kernel'
import type { RuntimeHost } from './runtime-host.ts'

type HostAuditType =
  | 'runtime_host.added'
  | 'runtime_host.created'
  | 'runtime_host.code_renewed'
  | 'runtime_host.update_requested'
  | 'runtime_host.edited'
  | 'runtime_host.started'
  | 'runtime_host.restarted'
  | 'runtime_host.removed'

export type RuntimeAuditEvent = {
  workspaceId: WorkspaceId
  type: HostAuditType | 'local_sessions.changed'
  actorId: MemberId
  payload: object
}

export const isWorkspaceHost = (host: Pick<RuntimeHost, 'ownerId'>) => host.ownerId === null

export const hostAuditEventOf = (
  type: HostAuditType,
  host: Pick<RuntimeHost, 'workspaceId' | 'id' | 'name'>,
  actorId: MemberId,
  details: object = {},
): RuntimeAuditEvent => ({
  workspaceId: host.workspaceId,
  type,
  actorId,
  payload: { hostId: host.id, name: host.name, ...details },
})

export const localSessionsAuditEventOf = (
  workspaceId: WorkspaceId,
  actorId: MemberId,
  allowed: boolean,
): RuntimeAuditEvent => ({ workspaceId, type: 'local_sessions.changed', actorId, payload: { allowed } })
