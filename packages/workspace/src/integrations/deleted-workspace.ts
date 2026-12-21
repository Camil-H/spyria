import type { ServerTransaction } from '@rocicorp/zero'
import { cancelSubscriptionOfDeletedWorkspaceIn } from '@spyria/billing/published'
import {
  enqueueJob,
  isWorkspaceDeleted,
  isWorkspaceSuspended,
  lockDuePurge,
  purgeWorkspaceChunk,
  purgeWorkspaceRows,
  requeueFailedCleanup,
  workspaceCleanupOf,
  workspacePurgeTargetsOf,
} from '@spyria/db/server-writes'
import type { Transact } from '@spyria/db/zero-queries'
import { chatId, log, type MemberId, memberId, type WorkspaceId } from '@spyria/kernel'
import { releaseWorkspaceConnectionsOnServer, removeMemberProfileOnServer } from '@spyria/profile/published'
import {
  haltChatRuntimeOnServer,
  pauseChatRuntimeOnServer,
  removeChatRuntimeOnServer,
  removeCreatedHostsOnServer,
  removeWarmRuntimesOnServer,
  stopCreatedHostsOnServer,
} from '@spyria/runtime/published'
import type { DeletedWorkspace } from '../contracts/repositories.ts'
import type { DeletedWorkspaceTransactor } from '../contracts/transactor.ts'
import { workspaceJobTypes } from '../domain/member.ts'

const purgeChunkRows = 5000

const deletedWorkspaceIn = (tx: ServerTransaction, workspaceId: WorkspaceId, actorId: MemberId): DeletedWorkspace => ({
  isDeleted: () => isWorkspaceDeleted(tx, workspaceId),
  isSuspended: () => isWorkspaceSuspended(tx, workspaceId),
  lockIfPurgeDue: () => lockDuePurge(tx, workspaceId),
  halt: async () => {
    for (const id of (await workspacePurgeTargetsOf(tx, workspaceId)).runtimeChatIds)
      await haltChatRuntimeOnServer(tx, workspaceId, chatId(id))
    await removeWarmRuntimesOnServer(tx, workspaceId)
    await stopCreatedHostsOnServer(tx, workspaceId)
  },
  pause: async () => {
    for (const id of (await workspacePurgeTargetsOf(tx, workspaceId)).runtimeChatIds)
      await pauseChatRuntimeOnServer(tx, workspaceId, chatId(id))
    await removeWarmRuntimesOnServer(tx, workspaceId)
    await stopCreatedHostsOnServer(tx, workspaceId)
  },
  release: async () => {
    const { memberIds, runtimeChatIds } = await workspacePurgeTargetsOf(tx, workspaceId)
    for (const id of runtimeChatIds) await removeChatRuntimeOnServer(tx, workspaceId, chatId(id))
    await removeWarmRuntimesOnServer(tx, workspaceId)
    await removeCreatedHostsOnServer(tx, workspaceId)
    for (const id of memberIds) await removeMemberProfileOnServer(tx, workspaceId, memberId(id))
    await releaseWorkspaceConnectionsOnServer(tx, workspaceId, actorId)
    await cancelSubscriptionOfDeletedWorkspaceIn(tx, workspaceId)
  },
  deleteLater: async (delayMilliseconds) => {
    await enqueueJob(tx, {
      workspaceId,
      type: workspaceJobTypes.purge,
      payload: { stage: 'delete', actorId },
      delayMilliseconds,
    })
  },
  cleanup: () => workspaceCleanupOf(tx, workspaceId),
  reportFailedCleanup: async ({ failed }) => {
    log.error({
      event: 'workspace.purge_blocked',
      body: 'A deleted workspace waits for its failed cleanup jobs, retried in an hour, before it is erased',
      attributes: {
        'workspace.id': workspaceId,
        'job.types': failed.map(({ type, count }) => `${type}×${count}`).join(','),
      },
    })
  },
  retryFailedCleanupLater: (delayMilliseconds) => requeueFailedCleanup(tx, workspaceId, delayMilliseconds),
  deleteChunk: () => purgeWorkspaceChunk(tx, workspaceId, purgeChunkRows),
  deleteAll: async () => {
    await purgeWorkspaceRows(tx, workspaceId)
    log.info({ event: 'workspace.purged', body: 'Workspace purged', attributes: { 'workspace.id': workspaceId } })
  },
})

export const createDeletedWorkspaceTransactor = (
  transact: Transact,
  workspaceId: WorkspaceId,
  actorId: MemberId,
): DeletedWorkspaceTransactor => ({
  run: (work) => transact((tx) => work({ deletedWorkspace: deletedWorkspaceIn(tx, workspaceId, actorId) })),
})
