import type { MemberId, RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { HostOffline, HostTooOldToUpdate } from '../domain/errors.ts'
import { canUpdateFromSpyria } from '../domain/host-version.ts'
import { hostAuditEventOf, isWorkspaceHost } from '../domain/runtime-audit.ts'
import { assertCanManage, assertNotRemoved } from '../domain/runtime-host.ts'

type Dependencies = { transactor: RuntimeTransactor }
type Input = {
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
}

export const updateRuntimeHost = (
  { transactor }: Dependencies,
  { workspaceId, memberId, permissions, hostId }: Input,
) =>
  transactor.run(async ({ runtimeHosts, auditEvents }) => {
    const host = assertCanManage(assertNotRemoved(await runtimeHosts.get(workspaceId, hostId)), memberId, permissions)
    if (host.status !== 'online') throw new HostOffline()
    if (!canUpdateFromSpyria(host)) throw new HostTooOldToUpdate()
    if (isWorkspaceHost(host))
      await auditEvents.record(hostAuditEventOf('runtime_host.update_requested', host, memberId))
    return { workspaceId, hostId: host.id }
  })
