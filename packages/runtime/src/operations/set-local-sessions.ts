import { type MemberId, requirePermissionIn, type WorkspaceId, type WorkspacePermission } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { localSessionsAuditEventOf } from '../domain/runtime-audit.ts'

type Dependencies = { transactor: RuntimeTransactor }
type Input = {
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  isOn: boolean
}

export const setLocalSessions = ({ transactor }: Dependencies, { workspaceId, memberId, permissions, isOn }: Input) => {
  requirePermissionIn(permissions, 'runtimes.manage')
  return transactor.run(async ({ workspaces, auditEvents }) => {
    await workspaces.setLocalSessions(workspaceId, isOn)
    await auditEvents.record(localSessionsAuditEventOf(workspaceId, memberId, isOn))
  })
}
