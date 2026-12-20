import { memberId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { haltAfterJobLeaseMilliseconds } from '../domain/workspace.ts'
import { operatorJob } from './close-workspace-by-operator.ts'

type Dependencies = { transactor: WorkspaceTransactor }
export type WorkspaceSuspension = 'suspended' | 'already_suspended' | 'being_removed'

export const suspendWorkspaceByOperator = ({ transactor }: Dependencies) =>
  transactor.run(async ({ workspaces, workspaceEvents }): Promise<WorkspaceSuspension> => {
    if (await workspaces.isDeleted()) return 'being_removed'
    const isSuspended = await workspaces.suspend({
      haltDelaysMilliseconds: [0, haltAfterJobLeaseMilliseconds],
      actorId: memberId(operatorJob),
    })
    if (!isSuspended) return 'already_suspended'
    await workspaceEvents.recordBySystem({ type: 'workspace.suspended', job: operatorJob, payload: {} })
    return 'suspended'
  })

export const resumeWorkspaceByOperator = ({ transactor }: Dependencies) =>
  transactor.run(async ({ workspaces, workspaceEvents }) => {
    if (await workspaces.isDeleted()) return 'being_removed' as const
    if (!(await workspaces.resume())) return 'not_suspended' as const
    await workspaceEvents.recordBySystem({ type: 'workspace.resumed', job: operatorJob, payload: {} })
    return 'resumed' as const
  })
