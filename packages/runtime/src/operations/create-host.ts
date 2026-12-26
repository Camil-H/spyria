import {
  type MemberId,
  requirePermissionIn,
  runtimeHostId,
  type WorkspaceId,
  type WorkspacePermission,
} from '@spyria/kernel'
import type { CreatedHostSettings } from '../contracts/machine-cloud.ts'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { hashSecret, installHostClaimLifetimeMilliseconds } from '../domain/claim.ts'
import { assertBelowLimit, type MachineSize, machineFieldsOf, requireHoursLeft } from '../domain/created-host.ts'
import { CreatedHostsOff } from '../domain/errors.ts'
import { HostName } from '../domain/host-name.ts'
import { hostAuditEventOf } from '../domain/runtime-audit.ts'
import { requireRuntimeHostsOnPlan, waitingHostOf } from '../domain/runtime-host.ts'
import { reconcileLater } from './reconcile-later.ts'

type Dependencies = { transactor: RuntimeTransactor; createdHosts?: CreatedHostSettings }
type Input = {
  id: string
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  name: string
  size: MachineSize
  idleStopMinutes: number | null
  now: number
}

export const createHost = async (
  { transactor, createdHosts }: Dependencies,
  { id, workspaceId, memberId, permissions, name, size, idleStopMinutes, now }: Input,
) => {
  requirePermissionIn(permissions, 'runtimes.manage')
  if (!createdHosts?.machineCloud || createdHosts.createdHostLimit < 1) throw new CreatedHostsOff()
  const host = {
    ...waitingHostOf({
      workspaceId,
      id: runtimeHostId(id),
      name: HostName(name),
      claimExpiresAt: now + installHostClaimLifetimeMilliseconds,
      createdBy: memberId,
      ownerId: null,
      createdAt: now,
    }),
    ...machineFieldsOf({ size, idleStopMinutes }, now),
  }
  const claimCodeHash = await hashSecret(await createdHosts.claimCodeOf({ workspaceId, hostId: host.id }))
  await transactor.run(async ({ runtimeHosts, workspaces, jobs, planLimits, auditEvents }) => {
    await workspaces.lock(workspaceId)
    requireRuntimeHostsOnPlan(await planLimits.lock(workspaceId))
    requireHoursLeft(size, await planLimits.usedUpHostSizes(workspaceId, now))
    assertBelowLimit(await runtimeHosts.listCreated(workspaceId), createdHosts.createdHostLimit)
    await runtimeHosts.add(host)
    await runtimeHosts.setSecretHash(host, 'claimCode', claimCodeHash)
    await reconcileLater(jobs, host)
    await auditEvents.record(hostAuditEventOf('runtime_host.created', host, memberId, { size, idleStopMinutes }))
  })
  return { id: host.id }
}
