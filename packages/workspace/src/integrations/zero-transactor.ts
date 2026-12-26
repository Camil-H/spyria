import type { Transaction } from '@rocicorp/zero'
import { lockPlanLimitsIn, releaseSeatIn, takeSeatIn } from '@spyria/billing/published'
import {
  appendChatEvent,
  appendWorkspaceEvent,
  enforcesSsoOn,
  enqueueJob,
  isWorkspaceDeleted,
  lockActiveAdminIds,
  lockInvitation,
  lockMembership,
  lockOpenInvitation,
  lockWorkspace,
  lockWorkspaceRole,
  resumeWorkspaceRow,
  scheduleWorkspaceDeletion,
  signOutMemberEverywhere,
  suspendWorkspaceRow,
  verifiedDomainClaimsOn,
} from '@spyria/db/server-writes'
import type {
  Chat as ChatRow,
  Invitation as InvitationRow,
  Membership as MembershipRow,
  Project as ProjectRow,
} from '@spyria/db/zero'
import {
  chatPermissionsOf,
  transactorOver,
  workspacePermissionsOf,
  type ZeroContext,
  zql,
} from '@spyria/db/zero-queries'
import {
  adminRoleId,
  browserSettingsFrom,
  ChatNotFound,
  type ChatPermission,
  type ChatRole,
  chatId,
  externalGuestRoleId,
  ForeignWorkspace,
  type MemberId,
  memberActor,
  memberId,
  memberRoleId,
  projectId,
  repositoryRestrictionsFrom,
  systemActor,
  type WorkspacePermission,
  workspaceId,
  workspacePermissions,
} from '@spyria/kernel'
import { regrantMemberToolsOnServer, removeMemberProfileOnServer } from '@spyria/profile/published'
import {
  refillWarmPoolsOnServer,
  removeChatRuntimeOnServer,
  removeMemberMachineOnServer,
  stopChatRuntimeOnServer,
  wakeKeptOnCreatedHostsOnServer,
} from '@spyria/runtime/published'
import type { UnitOfWork, WorkspaceTransactor } from '../contracts/transactor.ts'
import type { Chat, ChatChange } from '../domain/chat.ts'
import { ProjectNotFound } from '../domain/errors.ts'
import type { Invitation } from '../domain/invitation.ts'
import { type Member, workspaceJobTypes } from '../domain/member.ts'
import { Name } from '../domain/name.ts'
import type { Project } from '../domain/project.ts'

const toProject = ({ createdAt, ownerUserId, ...row }: ProjectRow): Project => ({
  ...row,
  id: projectId(row.id),
  workspaceId: workspaceId(row.workspaceId),
  ownerId: memberId(ownerUserId),
  name: Name(row.name),
})

const toChat = ({ createdAt, ownerKind, ownerUserId, ownerServiceIdentityId, ...row }: ChatRow): Chat => ({
  ...row,
  id: chatId(row.id),
  workspaceId: workspaceId(row.workspaceId),
  originChatId: row.originChatId === null ? null : chatId(row.originChatId),
  ownerId: memberId(ownerUserId ?? ''),
  name: Name(row.name),
})

const toChatRole = <Row extends { permissions: readonly string[] }>(row: Row) => ({
  ...row,
  permissions: row.permissions as ChatPermission[],
})

const chatFields = ({ ownerId, ...chat }: Chat) => chat

const toMember = (row: MembershipRow): Member => ({
  workspaceId: workspaceId(row.workspaceId),
  id: memberId(row.userId),
  role: row.role,
  removedAt: row.removedAt ?? null,
  accessExpiresAt: row.accessExpiresAt ?? null,
})

const toInvitation = (row: InvitationRow): Invitation => ({
  ...row,
  workspaceId: workspaceId(row.workspaceId),
  invitedBy: memberId(row.invitedBy),
  revokedAt: row.revokedAt ?? null,
  acceptedAt: row.acceptedAt ?? null,
  accessExpiresAt: row.accessExpiresAt ?? null,
})

const eventPayloadOf: Record<ChatChange['type'], (chat: Chat) => object> = {
  'chat.created': ({ name, type, originChatId, repository, baseBranch, startBranch }) => ({
    name,
    type,
    ...(originChatId && { originChatId }),
    ...(repository && { repository, baseBranch }),
    ...(startBranch && { startBranch }),
  }),
  'chat.renamed': ({ name }) => ({ name }),
  'chat.archived': () => ({}),
  'chat.visibility_changed': ({ visibility }) => ({ visibility }),
}

export const createZeroTransactor = (tx: Transaction, context: ZeroContext): WorkspaceTransactor => {
  const inContextWorkspace = <Row extends { workspaceId: string }>(row: Row) => {
    if (row.workspaceId !== context.workspaceId) throw new ForeignWorkspace()
    return row
  }
  const membershipsInContext = zql.memberships.where('workspaceId', context.workspaceId)
  const invitationsInContext = zql.invitations.where('workspaceId', context.workspaceId)
  const chatsInContext = zql.chats.where('workspaceId', context.workspaceId)
  const participantsInContext = zql.chatParticipants.where('workspaceId', context.workspaceId)
  const chatRolesInContext = zql.chatRoles.where('workspaceId', context.workspaceId)
  const workspaceRolesInContext = zql.workspaceRoles.where('workspaceId', context.workspaceId)
  const workspaceRoleOf = (row: {
    id: string
    name: string
    builtIn: boolean
    permissions: readonly { permission: string }[]
  }) => ({
    id: row.id,
    name: row.name,
    builtIn: row.builtIn,
    permissions: workspacePermissions.filter((permission) =>
      row.permissions.some((granted) => granted.permission === permission),
    ),
  })
  const workspaceRow = () => tx.run(zql.workspaces.where('workspaceId', context.workspaceId).one())
  const repositoryRestrictionsOf = async () =>
    repositoryRestrictionsFrom((await workspaceRow())?.repositoryRestrictions)
  const memberOf = async (id: MemberId) => {
    const row = await tx.run(membershipsInContext.where('userId', id).one())
    return row && toMember(row)
  }
  const workspaceRoleById = async (id: string) => {
    const row = await tx.run(workspaceRolesInContext.where('id', id).related('permissions').one())
    return row && workspaceRoleOf(row)
  }
  const grantsOf = async (roleId: string) =>
    tx.run(zql.workspaceRolePermissions.where('workspaceId', context.workspaceId).where('roleId', roleId))
  const chatRoleRowOf = (role: ChatRole) => ({
    workspaceId: context.workspaceId,
    id: role.id,
    name: role.name,
    permissions: [...role.permissions],
  })
  const recordChatEvent = async (event: Omit<Parameters<typeof appendChatEvent>[1], 'workspaceId' | 'createdAt'>) => {
    if (tx.location === 'server')
      await appendChatEvent(tx, { ...event, workspaceId: context.workspaceId, createdAt: new Date() })
  }
  const unitOfWork: UnitOfWork = {
    workspaces: {
      isDeleted: () => isWorkspaceDeleted(tx, context.workspaceId),
      setSetupCommands: async (commands) => {
        await tx.mutate.workspaces.update({ workspaceId: context.workspaceId, setupCommands: commands })
        await refillWarmPoolsOnServer(tx, context.workspaceId)
      },
      setDevLoop: async (settings) => {
        await tx.mutate.workspaces.update({ workspaceId: context.workspaceId, devLoop: settings })
      },
      browserSettings: async () => browserSettingsFrom((await workspaceRow())?.browser),
      setBrowserSettings: async (settings) => {
        await tx.mutate.workspaces.update({ workspaceId: context.workspaceId, browser: settings })
      },
      repositoryRestrictions: repositoryRestrictionsOf,
      lockRepositoryRestrictions: async () => {
        await lockWorkspace(tx, context.workspaceId)
        return repositoryRestrictionsOf()
      },
      setRepositoryRestrictions: async (restrictions) => {
        await tx.mutate.workspaces.update({ workspaceId: context.workspaceId, repositoryRestrictions: restrictions })
      },
      scheduleDeletion: async ({ purgeAt, haltDelayMilliseconds, actorId }) => {
        await scheduleWorkspaceDeletion(tx, context.workspaceId, purgeAt)
        await enqueueJob(tx, {
          workspaceId: context.workspaceId,
          type: workspaceJobTypes.halt,
          payload: { actorId },
          delayMilliseconds: haltDelayMilliseconds,
        })
        await enqueueJob(tx, {
          workspaceId: context.workspaceId,
          type: workspaceJobTypes.purge,
          payload: { stage: 'release', actorId },
          delayMilliseconds: Math.max(purgeAt - Date.now(), 0),
        })
      },
      suspend: async ({ haltDelaysMilliseconds, actorId }) => {
        if (!(await suspendWorkspaceRow(tx, context.workspaceId))) return false
        for (const delayMilliseconds of haltDelaysMilliseconds)
          await enqueueJob(tx, {
            workspaceId: context.workspaceId,
            type: workspaceJobTypes.halt,
            payload: { actorId },
            delayMilliseconds,
          })
        return true
      },
      resume: async () => {
        if (!(await resumeWorkspaceRow(tx, context.workspaceId))) return false
        await wakeKeptOnCreatedHostsOnServer(tx, context.workspaceId, context.billing)
        return true
      },
    },
    memberships: {
      get: memberOf,
      lock: async (id) => {
        await lockActiveAdminIds(tx, context.workspaceId)
        await lockMembership(tx, context.workspaceId, id)
        return memberOf(id)
      },
      findByEmail: async (email) => {
        const user = await tx.run(
          zql.users
            .where('email', email)
            .related('memberships', (membership) => membership.where('workspaceId', context.workspaceId)),
        )
        const [row] = user.flatMap((found) => found.memberships)
        return row && toMember(row)
      },
      permissions: (id) => workspacePermissionsOf(tx, context.workspaceId, id),
      activeAdminIds: async () => {
        await lockActiveAdminIds(tx, context.workspaceId)
        const admins = await tx.run(membershipsInContext.where('role', adminRoleId).where('removedAt', 'IS', null))
        return admins.map((row) => memberId(row.userId))
      },
      countActiveInsiders: async () =>
        (await tx.run(membershipsInContext.where('removedAt', 'IS', null).where('role', '!=', externalGuestRoleId)))
          .length,
      save: ({ id, role, removedAt, accessExpiresAt }) =>
        tx.mutate.memberships.update({
          workspaceId: context.workspaceId,
          userId: id,
          role,
          removedAt,
          accessExpiresAt,
        }),
    },
    invitations: {
      lock: async (id) => {
        await lockInvitation(tx, context.workspaceId, id)
        const row = await tx.run(invitationsInContext.where('id', id).one())
        return row && toInvitation(row)
      },
      lockOpen: async (email) => {
        await lockOpenInvitation(tx, context.workspaceId, email)
        const row = await tx.run(
          invitationsInContext
            .where('email', email)
            .where('revokedAt', 'IS', null)
            .where('acceptedAt', 'IS', null)
            .one(),
        )
        return row && toInvitation(row)
      },
      countPendingInsiders: async (now) =>
        (
          await tx.run(
            invitationsInContext
              .where('revokedAt', 'IS', null)
              .where('acceptedAt', 'IS', null)
              .where('expiresAt', '>', now)
              .where('role', '!=', externalGuestRoleId),
          )
        ).length,
      add: (invitation) => tx.mutate.invitations.insert(inContextWorkspace(invitation)),
      save: (invitation) => tx.mutate.invitations.update(inContextWorkspace(invitation)),
    },
    memberAccess: {
      revoke: async (id) => {
        await signOutMemberEverywhere(tx, context.workspaceId, id)
        await removeMemberMachineOnServer(tx, context.workspaceId, id)
        await removeMemberProfileOnServer(tx, context.workspaceId, id)
      },
      endSessions: async (id) => {
        await signOutMemberEverywhere(tx, context.workspaceId, id)
      },
      regrantToolsLater: (id) => regrantMemberToolsOnServer(tx, context.workspaceId, id),
      stopTurnsLater: async (change) => {
        await enqueueJob(tx, {
          workspaceId: context.workspaceId,
          type: workspaceJobTypes.memberRemoved,
          payload: change,
          delayMilliseconds: 0,
        })
      },
    },
    workspaceEvents: {
      record: async ({ actorId, ...event }) => {
        await appendWorkspaceEvent(tx, { ...event, actor: memberActor(actorId), workspaceId: context.workspaceId })
      },
      recordBySystem: async ({ job, ...event }) => {
        await appendWorkspaceEvent(tx, { ...event, actor: systemActor(job), workspaceId: context.workspaceId })
      },
    },
    domainClaims: {
      of: async (domain) => {
        const claims = await verifiedDomainClaimsOn(tx, context.workspaceId, domain)
        const claiming = claims.find((claim) => claim.domain === domain)
        return {
          claimingWorkspaceId: claiming && workspaceId(claiming.workspaceId),
          workspaceDomains: claims
            .filter((claim) => claim.workspaceId === context.workspaceId)
            .map((claim) => claim.domain),
          enforcesSso: await enforcesSsoOn(tx, context.workspaceId),
        }
      },
    },
    planLimits: {
      lock: () => lockPlanLimitsIn(tx, context.workspaceId, context.billing ?? 'off'),
      takeSeat: async (seat) => {
        await takeSeatIn(tx, context.workspaceId, context.billing ?? 'off', seat)
      },
      releaseSeat: () => releaseSeatIn(tx, context.workspaceId, context.billing ?? 'off'),
    },
    projects: {
      get: async (id) => {
        const row = await tx.run(zql.projects.where('workspaceId', context.workspaceId).where('id', id).one())
        if (!row) throw new ProjectNotFound(id)
        return toProject(row)
      },
      add: ({ ownerId, ...project }) =>
        tx.mutate.projects.insert({ ...inContextWorkspace(project), ownerUserId: ownerId, createdAt: Date.now() }),
      save: ({ ownerId, ...project }) => tx.mutate.projects.update(inContextWorkspace(project)),
    },
    chats: {
      get: async (id) => {
        const row = await tx.run(chatsInContext.where('id', id).one())
        if (!row) throw new ChatNotFound(id)
        return toChat(row)
      },
      find: async (id) => {
        const row = await tx.run(chatsInContext.where('id', id).one())
        return row && toChat(row)
      },
      record: async ({ type, chat, actorId }) => {
        const changedAt = new Date()
        if (type === 'chat.created') {
          await tx.mutate.chats.insert({
            ...chatFields(inContextWorkspace(chat)),
            ownerKind: 'user',
            ownerUserId: chat.ownerId,
            ownerServiceIdentityId: null,
            subagentPolicy: 'auto',
            localSession: chat.type === 'runtime' ? null : false,
            createdAt: changedAt.getTime(),
          })
          await tx.mutate.chatParticipants.insert({
            workspaceId: chat.workspaceId,
            chatId: chat.id,
            userId: chat.ownerId,
            roleId: 'owner',
          })
        } else await tx.mutate.chats.update(chatFields(inContextWorkspace(chat)))
        if (tx.location === 'server')
          await appendChatEvent(tx, {
            workspaceId: chat.workspaceId,
            chatId: chat.id,
            type,
            actor: memberActor(actorId),
            payload: eventPayloadOf[type](chat),
            createdAt: changedAt,
          })
      },
      listByProject: async (id) =>
        (
          await tx.run(chatsInContext.whereExists('participants', (participant) => participant.where('projectId', id)))
        ).map(toChat),
      listRuntimeChats: async () => (await tx.run(chatsInContext.where('type', 'runtime'))).map(toChat),
      ...chatPermissionsOf(tx, context.workspaceId),
      participantRoles: async (id) =>
        (await tx.run(participantsInContext.where('chatId', id).related('role'))).map((row) => ({
          memberId: memberId(row.userId),
          permissions: (row.role?.permissions ?? []) as ChatPermission[],
        })),
      changeRole: async ({ chatId: id, memberId: member, roleId, actorId }) => {
        await tx.mutate.chatParticipants.update({
          workspaceId: context.workspaceId,
          chatId: id,
          userId: member,
          roleId,
        })
        await recordChatEvent({
          chatId: id,
          type: 'member.role_changed',
          actor: memberActor(actorId),
          payload: { memberId: member, roleId },
        })
      },
      participatedBy: async (member) =>
        (
          await tx.run(
            chatsInContext.where(({ or, cmp, exists }) =>
              or(
                cmp('ownerUserId', member),
                exists('participants', (participant) => participant.where('userId', member)),
              ),
            ),
          )
        ).map(toChat),
      removeParticipant: async ({ chatId: id, memberId: member, actorId }) => {
        await tx.mutate.chatParticipants.delete({ workspaceId: context.workspaceId, chatId: id, userId: member })
        await recordChatEvent({
          chatId: id,
          type: 'member.removed',
          actor: memberActor(actorId),
          payload: { memberId: member },
        })
      },
      sharesAChat: async ([memberId, otherMemberId]) =>
        (await tx.run(
          participantsInContext
            .where('userId', memberId)
            .whereExists('chat', (chat) =>
              chat.whereExists('participants', (participant) => participant.where('userId', otherMemberId)),
            )
            .one(),
        )) !== undefined,
      includeParticipant: async ({ chatId: id, memberId: member, actorId }) => {
        if (await tx.run(participantsInContext.where('chatId', id).where('userId', member).one())) return
        await tx.mutate.chatParticipants.insert({
          workspaceId: context.workspaceId,
          chatId: id,
          userId: member,
          roleId: 'prompter',
        })
        await recordChatEvent({
          chatId: id,
          type: 'member.invited',
          actor: memberActor(actorId),
          payload: { memberId: member, roleId: 'prompter' },
        })
      },
      transfer: async ({ chat, ownerId, actorId }) => {
        const participant = { workspaceId: context.workspaceId, chatId: chat.id }
        await tx.mutate.chatParticipants.delete({ ...participant, userId: chat.ownerId })
        await tx.mutate.chatParticipants.upsert({ ...participant, userId: ownerId, roleId: 'owner' })
        await tx.mutate.chats.update({ workspaceId: context.workspaceId, id: chat.id, ownerUserId: ownerId })
        await recordChatEvent({
          chatId: chat.id,
          type: 'chat.transferred',
          actor: memberActor(actorId),
          payload: { fromId: chat.ownerId, toId: ownerId },
        })
      },
      placeInSidebar: async ({ memberId: member, chatIds }) => {
        const participantsOf = participantsInContext.where('userId', member)
        for (const [sidebarPosition, id] of chatIds.entries()) {
          if (!(await tx.run(participantsOf.where('chatId', id).one()))) throw new ChatNotFound(id)
          await tx.mutate.chatParticipants.update({
            workspaceId: context.workspaceId,
            chatId: id,
            userId: member,
            sidebarPosition,
          })
        }
      },
      file: async ({ chatId: id, memberId: member, projectId: filedProjectId }) => {
        if (!(await tx.run(participantsInContext.where('chatId', id).where('userId', member).one())))
          throw new ChatNotFound(id)
        await tx.mutate.chatParticipants.update({
          workspaceId: context.workspaceId,
          chatId: id,
          userId: member,
          projectId: filedProjectId,
        })
      },
      projectOf: async ({ chatId: id, memberId: member }) => {
        const participant = await tx.run(participantsInContext.where('chatId', id).where('userId', member).one())
        return participant?.projectId ? projectId(participant.projectId) : null
      },
    },
    chatRoles: {
      get: async (id) => {
        const row = await tx.run(chatRolesInContext.where('id', id).one())
        return row && toChatRole(row)
      },
      list: async () => (await tx.run(chatRolesInContext)).map(toChatRole),
      holders: async (id) => {
        const rows = await tx.run(participantsInContext.where('roleId', id))
        return {
          memberCount: new Set(rows.map((row) => row.userId)).size,
          chatCount: new Set(rows.map((row) => row.chatId)).size,
        }
      },
      add: (role) => tx.mutate.chatRoles.insert({ ...chatRoleRowOf(role), builtIn: false }),
      save: (role) => tx.mutate.chatRoles.update(chatRoleRowOf(role)),
      remove: (id) => tx.mutate.chatRoles.delete({ workspaceId: context.workspaceId, id }),
    },
    workspaceRoles: {
      get: workspaceRoleById,
      lock: async (id) => {
        await lockWorkspaceRole(tx, context.workspaceId, id)
        return workspaceRoleById(id)
      },
      list: async () => (await tx.run(workspaceRolesInContext.related('permissions'))).map(workspaceRoleOf),
      holders: async (id) => ({
        memberCount: (await tx.run(membershipsInContext.where('role', id).where('removedAt', 'IS', null))).length,
        inviteCount: (
          await tx.run(
            invitationsInContext.where('role', id).where('revokedAt', 'IS', null).where('acceptedAt', 'IS', null),
          )
        ).length,
      }),
      add: async (role) => {
        await tx.mutate.workspaceRoles.insert({
          workspaceId: context.workspaceId,
          id: role.id,
          name: role.name,
          builtIn: false,
        })
        for (const permission of role.permissions)
          await tx.mutate.workspaceRolePermissions.insert({
            workspaceId: context.workspaceId,
            roleId: role.id,
            permission,
          })
      },
      save: async (role) => {
        await tx.mutate.workspaceRoles.update({ workspaceId: context.workspaceId, id: role.id, name: role.name })
        for (const granted of await grantsOf(role.id))
          if (!role.permissions.includes(granted.permission as WorkspacePermission))
            await tx.mutate.workspaceRolePermissions.delete(granted)
        for (const permission of role.permissions)
          await tx.mutate.workspaceRolePermissions.upsert({
            workspaceId: context.workspaceId,
            roleId: role.id,
            permission,
          })
      },
      remove: async (id) => {
        for (const removed of await tx.run(membershipsInContext.where('role', id).where('removedAt', 'IS NOT', null)))
          await tx.mutate.memberships.update({ ...removed, role: memberRoleId })
        for (const granted of await grantsOf(id)) await tx.mutate.workspaceRolePermissions.delete(granted)
        await tx.mutate.workspaceRoles.delete({ workspaceId: context.workspaceId, id })
      },
    },
    chatRuntimes: {
      remove: (chatId) => removeChatRuntimeOnServer(tx, context.workspaceId, chatId),
      stop: (chatId) => stopChatRuntimeOnServer(tx, context.workspaceId, chatId),
    },
  }
  return transactorOver(tx, unitOfWork)
}
