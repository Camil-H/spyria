import type { MemberId, RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import { requirePermissionIn } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { canRestartNow, createdHostOf, requireHoursLeft, sizeAtStartOf, wanting } from '../domain/created-host.ts'
import { RestartRefused } from '../domain/errors.ts'
import { hostAuditEventOf } from '../domain/runtime-audit.ts'
import { assertNotRemoved } from '../domain/runtime-host.ts'
import { reconcileLater } from './reconcile-later.ts'

type Input = {
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
  now: number
}

export const restartCreatedHost = ({ transactor }: { transactor: RuntimeTransactor }, input: Input) =>
  transactor.run(async ({ runtimeHosts, runtimes, jobs, planLimits, auditEvents }) => {
    requirePermissionIn(input.permissions, 'runtimes.manage')
    const host = createdHostOf(assertNotRemoved(await runtimeHosts.get(input.workspaceId, input.hostId)))
    if (!canRestartNow(host, await runtimes.lockOnHost(input.workspaceId, host.id))) throw new RestartRefused()
    requireHoursLeft(sizeAtStartOf(host), await planLimits.usedUpHostSizes(input.workspaceId, input.now))
    await runtimeHosts.save(wanting(host, 'restarted'))
    await reconcileLater(jobs, host)
    await auditEvents.record(hostAuditEventOf('runtime_host.restarted', host, input.memberId))
  })
