import { memberId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { haltAfterJobLeaseMilliseconds, workspaceDeletionGraceMilliseconds } from '../domain/workspace.ts'

type Dependencies = { transactor: WorkspaceTransactor }

export const operatorJob = 'operator'

export const closeWorkspaceByOperator = ({ transactor }: Dependencies, { now }: { now: number }) =>
  transactor.run(async ({ workspaces, chats, chatRuntimes, workspaceEvents }) => {
    if (await workspaces.isDeleted()) return
    const purgeAt = now + workspaceDeletionGraceMilliseconds
    await workspaces.scheduleDeletion({
      purgeAt,
      haltDelayMilliseconds: haltAfterJobLeaseMilliseconds,
      actorId: memberId(operatorJob),
    })
    for (const chat of await chats.listRuntimeChats()) await chatRuntimes.stop(chat.id)
    await workspaceEvents.recordBySystem({
      type: 'workspace.deleted',
      job: operatorJob,
      payload: { purgeAt: new Date(purgeAt).toISOString() },
    })
  })
