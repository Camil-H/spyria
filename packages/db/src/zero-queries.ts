import {
  createBuilder,
  defineQueries,
  defineQuery,
  type Query,
  type ServerTransaction,
  type Transaction,
} from '@rocicorp/zero'
import {
  type ChatId,
  DomainError,
  externalGuestRoleId,
  hasAccessAt,
  type MemberId,
  memberRoleId,
  permissionsOf,
  type SignedInThrough,
  type Transactor,
  type WorkspaceId,
  type WorkspacePermission,
} from '@spyria/kernel'
import { z } from 'zod/mini'
import { type Schema, schema } from './zero.ts'

export type ZeroContext = {
  userId: MemberId
  workspaceId: WorkspaceId
  signedInThrough?: SignedInThrough
  externalGuestsCanSignIn?: boolean
  billing?: 'off' | 'stripe'
  historySince?: number | null
  spyriaAgentImage?: string
  limitMessage?: (isPrompt: boolean) => void
}

export type Transact = <Result>(work: (tx: ServerTransaction) => Promise<Result>) => Promise<Result>
export type Job = {
  workspaceId: WorkspaceId
  payload: unknown
  isLastAttempt: boolean
  isRetry?: boolean
  transact: Transact
}

export const zql = createBuilder(schema)

const skippingRefusedRebase = <Result>(tx: Transaction, work: () => Promise<Result>) =>
  tx.location === 'client' && tx.reason === 'rebase'
    ? work().catch((error: unknown) => {
        if (error instanceof DomainError) return undefined as Result
        throw error
      })
    : work()

export const transactorOver = <UnitOfWork>(tx: Transaction, unitOfWork: UnitOfWork): Transactor<UnitOfWork> => ({
  run: (work) => skippingRefusedRebase(tx, () => work(unitOfWork)),
})

export const transactingTransactor = <UnitOfWork>(
  transact: Transact,
  transactorOf: (tx: Transaction) => Transactor<UnitOfWork>,
): Transactor<UnitOfWork> => ({
  run: (work) => transact((tx) => transactorOf(tx).run(work)),
})

declare module '@rocicorp/zero' {
  interface DefaultTypes {
    context: ZeroContext
  }
}

const activeMember = (userId: MemberId) => (membership: Query<'memberships', Schema>) =>
  membership.where('userId', userId).where('removedAt', 'IS', null)

const activeInsider = (userId: MemberId) => (membership: Query<'memberships', Schema>) =>
  activeMember(userId)(membership).where('role', '!=', externalGuestRoleId)

export const readableBy = (userId: MemberId) => (chat: Query<'chats', Schema>) =>
  chat.where(({ or, and, cmp, exists }) =>
    or(
      exists('participants', (participant) => participant.where('userId', userId)),
      and(cmp('visibility', 'public'), exists('memberships', activeInsider(userId))),
    ),
  )

const sharingAChatWith = (userId: MemberId) => (participation: Query<'chatParticipants', Schema>) =>
  participation.whereExists('chat', (chat) =>
    chat.whereExists('participants', (participant) => participant.where('userId', userId)),
  )

const visibleTo = (userId: MemberId) => (membership: Query<'memberships', Schema>) =>
  membership.where(({ or, cmp, exists }) =>
    or(
      cmp('userId', userId),
      exists('workspaceMemberships', activeInsider(userId)),
      exists('participations', sharingAChatWith(userId)),
    ),
  )

const id = z.string().check(z.minLength(1))
export const pinnedStepTypes = ['question', 'pull_request', 'dev_loop']
export const searchTextMinimumLength = 2
export const searchResultLimit = 30
export const searchTextMaximumLength = 200
const searchText = z.string().check(z.minLength(searchTextMinimumLength), z.maxLength(searchTextMaximumLength))
export const likeEscaped = (text: string) => text.replace(/[\\%_]/g, '\\$&')
export const caseVariantsOf = (text: string) => {
  const lowered = text.toLowerCase()
  if (!/[^\p{ASCII}]/u.test(lowered)) return [lowered]
  const titled = lowered.replace(/(^|\s)(\S)/gu, (_, space: string, letter: string) => space + letter.toUpperCase())
  return [...new Set([lowered, titled, lowered.toUpperCase()])]
}

const keptSinceOf = (ctx: ZeroContext, browserHistorySince?: number) =>
  (ctx.historySince === undefined ? browserHistorySince : ctx.historySince) ?? 0
const keptBy = (ctx: ZeroContext, browserHistorySince?: number) => (message: Query<'messages', Schema>) =>
  message.where('historyDatedAt', '>=', keptSinceOf(ctx, browserHistorySince))
const messagesOf = (ctx: ZeroContext, chatId: string, browserHistorySince?: number) =>
  keptBy(
    ctx,
    browserHistorySince,
  )(zql.messages.where('workspaceId', ctx.workspaceId).where('chatId', chatId)).whereExists(
    'chat',
    readableBy(ctx.userId),
  )
const deletedOriginalCreatedAt = 0
const rootMessagesOf = (ctx: ZeroContext, chatId: string, browserHistorySince?: number) =>
  messagesOf(ctx, chatId, browserHistorySince).where(({ or, and, cmp }) =>
    or(
      and(cmp('threadRootId', 'IS', null), or(cmp('replyToId', 'IS', null), cmp('kind', 'member'))),
      cmp('originalCreatedAt', '<', Math.max(keptSinceOf(ctx, browserHistorySince), deletedOriginalCreatedAt + 1)),
    ),
  )
const time = z.int().check(z.nonnegative())
const keptArguments = { historySince: z.optional(time) }
const repliesBy = (authorId: MemberId) => (reply: Query<'messages', Schema>) => reply.where('authorId', authorId)
const repliesOfOthers = (userId: MemberId) => (reply: Query<'messages', Schema>) =>
  reply.where('deletedAt', 'IS', null).where('authorId', '!=', userId)

const activeMemberWith =
  (userId: MemberId, permission: WorkspacePermission) => (membership: Query<'memberships', Schema>) =>
    activeMember(userId)(membership).whereExists('workspaceRole', (role) =>
      role.whereExists('permissions', (granted) => granted.where('permission', permission)),
    )

export const workspacePermissionsOf = async (tx: Transaction, workspaceId: WorkspaceId, userId: MemberId) => {
  const membership = await tx.run(
    activeMember(userId)(zql.memberships.where('workspaceId', workspaceId))
      .related('workspaceRole', (role) => role.related('permissions'))
      .one(),
  )
  return membership?.workspaceRole?.permissions.map((granted) => granted.permission as WorkspacePermission) ?? []
}

export const isActiveMember = async (tx: Transaction, workspaceId: WorkspaceId, userId: MemberId) =>
  (await tx.run(activeMember(userId)(zql.memberships.where('workspaceId', workspaceId)).one())) !== undefined

export const isOwnerRemoved = async (tx: Transaction, workspaceId: WorkspaceId, ownerId: string | null) => {
  if (ownerId === null) return false
  const owner = await tx.run(zql.memberships.where('workspaceId', workspaceId).where('userId', ownerId).one())
  return owner !== undefined && (owner.removedAt !== null || !hasAccessAt(owner, Date.now()))
}

export const chatPermissionsOf = (tx: Transaction, workspaceId: WorkspaceId) => ({
  permissions: async (chatId: ChatId, memberId: MemberId) => {
    const chat = await tx.run(
      zql.chats
        .where('workspaceId', workspaceId)
        .where('id', chatId)
        .related('participants', (participant) => participant.where('userId', memberId).related('role'))
        .related('memberships', (membership) => membership.where('userId', memberId))
        .one(),
    )
    const membership = chat?.memberships[0]
    if (!chat || (membership && !hasAccessAt(membership, Date.now()))) return []
    return permissionsOf(chat, chat.participants[0]?.role, membership?.role ?? memberRoleId)
  },
})

export const queries = defineQueries({
  users: defineQuery(({ ctx }) =>
    zql.users.whereExists('memberships', (membership) =>
      visibleTo(ctx.userId)(membership.where('workspaceId', ctx.workspaceId).where('removedAt', 'IS', null)),
    ),
  ),
  workspaces: defineQuery(({ ctx }) => {
    const memberOf = zql.workspaces
      .where('deletedAt', 'IS', null)
      .whereExists('memberships', (membership) => membership.where('userId', ctx.userId).where('removedAt', 'IS', null))
      .orderBy('createdAt', 'asc')
    return ctx.signedInThrough === 'workspace sso' || ctx.signedInThrough === 'email code'
      ? memberOf.where('workspaceId', ctx.workspaceId)
      : memberOf
  }),
  workspacePlans: defineQuery(({ ctx }) => {
    const plans = zql.workspacePlans.where('workspaceId', ctx.workspaceId)
    return ctx.billing === 'stripe' ? plans : plans.where(({ or }) => or())
  }),
  memberships: defineQuery(({ ctx }) => visibleTo(ctx.userId)(zql.memberships.where('workspaceId', ctx.workspaceId))),
  workspaceRoles: defineQuery(({ ctx }) => zql.workspaceRoles.where('workspaceId', ctx.workspaceId)),
  workspaceRolePermissions: defineQuery(({ ctx }) =>
    zql.workspaceRolePermissions.where('workspaceId', ctx.workspaceId),
  ),
  invitations: defineQuery(({ ctx }) =>
    zql.invitations
      .where('workspaceId', ctx.workspaceId)
      .where('revokedAt', 'IS', null)
      .where('acceptedAt', 'IS', null)
      .whereExists('memberships', activeMemberWith(ctx.userId, 'members.invite'))
      .orderBy('createdAt', 'asc'),
  ),
  serviceIdentities: defineQuery(({ ctx }) => zql.serviceIdentities.where('workspaceId', ctx.workspaceId)),
  projects: defineQuery(({ ctx }) =>
    zql.projects.where('workspaceId', ctx.workspaceId).where('ownerUserId', ctx.userId).orderBy('createdAt', 'asc'),
  ),
  chats: defineQuery(({ ctx }) =>
    readableBy(ctx.userId)(zql.chats.where('workspaceId', ctx.workspaceId)).orderBy('createdAt', 'asc'),
  ),
  chatRoles: defineQuery(({ ctx }) => zql.chatRoles.where('workspaceId', ctx.workspaceId)),
  chatParticipants: defineQuery(({ ctx }) =>
    zql.chatParticipants.where('workspaceId', ctx.workspaceId).whereExists('chat', readableBy(ctx.userId)),
  ),
  latestMessages: defineQuery(z.object(keptArguments), ({ ctx, args }) =>
    readableBy(ctx.userId)(zql.chats.where('workspaceId', ctx.workspaceId)).related('messages', (message) =>
      keptBy(
        ctx,
        args.historySince,
      )(message)
        .where('kind', 'IN', ['member', 'agent'])
        .where('deletedAt', 'IS', null)
        .where('threadRootId', 'IS', null)
        .where(({ or, cmp }) => or(cmp('authorId', 'IS', null), cmp('authorId', '!=', ctx.userId)))
        .orderBy('seq', 'desc')
        .limit(1),
    ),
  ),
  followedThreadReplies: defineQuery(z.object(keptArguments), ({ ctx, args }) => {
    const kept = keptBy(ctx, args.historySince)
    return readableBy(ctx.userId)(zql.chats.where('workspaceId', ctx.workspaceId).where('type', 'channel')).related(
      'messages',
      (root) =>
        kept(root)
          .where('threadRootId', 'IS', null)
          .where(({ or, cmp, exists }) =>
            or(
              cmp('authorId', ctx.userId),
              exists('threadReplies', (reply) => kept(repliesBy(ctx.userId)(reply))),
            ),
          )
          .whereExists('threadReplies', (reply) => kept(repliesOfOthers(ctx.userId)(reply)))
          .related('threadReplies', (reply) =>
            kept(repliesOfOthers(ctx.userId)(reply)).orderBy('seq', 'desc').limit(1),
          ),
    )
  }),
  latestAgentActivity: defineQuery(z.object(keptArguments), ({ ctx, args }) =>
    readableBy(ctx.userId)(zql.chats.where('workspaceId', ctx.workspaceId).where('type', 'runtime')).related(
      'messages',
      (message) =>
        keptBy(
          ctx,
          args.historySince,
        )(message)
          .where('kind', 'IN', ['agent', 'step', 'notice'])
          .where('authorId', 'IS', null)
          .orderBy('seq', 'desc')
          .limit(1),
    ),
  ),
  chatMessages: defineQuery(
    z.object({ chatId: id, limit: z.number(), since: time, ...keptArguments }),
    ({ ctx, args }) =>
      rootMessagesOf(ctx, args.chatId, args.historySince)
        .where('createdAt', '>=', args.since)
        .orderBy('seq', 'desc')
        .limit(args.limit)
        .related('replies', keptBy(ctx, args.historySince))
        .related('threadReplies', keptBy(ctx, args.historySince)),
  ),
  chatEarlierRoot: defineQuery(z.object({ chatId: id, before: time, ...keptArguments }), ({ ctx, args }) =>
    rootMessagesOf(ctx, args.chatId, args.historySince)
      .where('createdAt', '<', args.before)
      .orderBy('seq', 'desc')
      .limit(1),
  ),
  searchMessages: defineQuery(z.object({ text: searchText, ...keptArguments }), ({ ctx, args }) =>
    keptBy(
      ctx,
      args.historySince,
    )(zql.messages.where('workspaceId', ctx.workspaceId))
      .where('kind', 'IN', ['member', 'agent'])
      .where('deletedAt', 'IS', null)
      .where(({ or, cmp }) =>
        or(...caseVariantsOf(args.text).map((variant) => cmp('body', 'ILIKE', `%${likeEscaped(variant)}%`))),
      )
      .whereExists('chat', readableBy(ctx.userId))
      .orderBy('createdAt', 'desc')
      .limit(searchResultLimit),
  ),
  chatPinnedSteps: defineQuery(z.object({ chatId: id, ...keptArguments }), ({ ctx, args }) =>
    messagesOf(ctx, args.chatId, args.historySince).where('kind', 'step').where('body', 'IN', pinnedStepTypes),
  ),
  chatOwnPrompt: defineQuery(z.object({ chatId: id, ...keptArguments }), ({ ctx, args }) =>
    messagesOf(ctx, args.chatId, args.historySince).where('kind', 'member').where('authorId', ctx.userId).limit(1),
  ),
  readMarkers: defineQuery(({ ctx }) =>
    zql.readMarkers
      .where('workspaceId', ctx.workspaceId)
      .where('userId', ctx.userId)
      .whereExists('chat', readableBy(ctx.userId)),
  ),
  threadReadMarkers: defineQuery(({ ctx }) =>
    zql.threadReadMarkers
      .where('workspaceId', ctx.workspaceId)
      .where('userId', ctx.userId)
      .whereExists('chat', readableBy(ctx.userId)),
  ),
  runtimeOrigins: defineQuery(({ ctx }) =>
    zql.runtimeOrigins.where('workspaceId', ctx.workspaceId).whereExists('chat', readableBy(ctx.userId)),
  ),
  llmCredentials: defineQuery(({ ctx }) =>
    zql.llmCredentials.where('workspaceId', ctx.workspaceId).where('userId', ctx.userId),
  ),
  githubApps: defineQuery(({ ctx }) => zql.githubApps.where('workspaceId', ctx.workspaceId)),
  githubConnections: defineQuery(({ ctx }) =>
    zql.githubConnections.where('workspaceId', ctx.workspaceId).where('userId', ctx.userId),
  ),
  workspaceOnboarding: defineQuery(({ ctx }) => zql.workspaceOnboarding.where('workspaceId', ctx.workspaceId)),
  memberOnboarding: defineQuery(({ ctx }) =>
    zql.memberOnboarding.where('workspaceId', ctx.workspaceId).where('userId', ctx.userId),
  ),
  workspaceConnections: defineQuery(({ ctx }) =>
    zql.workspaceConnections.where('workspaceId', ctx.workspaceId).orderBy('name', 'asc'),
  ),
  connectionAccess: defineQuery(({ ctx }) => zql.connectionAccess.where('workspaceId', ctx.workspaceId)),
  toolApprovals: defineQuery(({ ctx }) =>
    zql.toolApprovals.where('workspaceId', ctx.workspaceId).where('userId', ctx.userId),
  ),
  toolConnections: defineQuery(({ ctx }) =>
    zql.toolConnections.where('workspaceId', ctx.workspaceId).where('userId', ctx.userId),
  ),
  chatBrowserPages: defineQuery(z.object({ chatId: id }), ({ ctx, args }) =>
    zql.browserPages
      .where('workspaceId', ctx.workspaceId)
      .where('chatId', args.chatId)
      .whereExists('chat', readableBy(ctx.userId)),
  ),
  sources: defineQuery(({ ctx }) =>
    zql.sources.where('workspaceId', ctx.workspaceId).whereExists('chat', readableBy(ctx.userId)),
  ),
  chatUsage: defineQuery(z.object({ chatId: id }), ({ ctx, args }) =>
    zql.usageEntries
      .where('workspaceId', ctx.workspaceId)
      .where('chatId', args.chatId)
      .whereExists('chat', readableBy(ctx.userId)),
  ),
  monthUsage: defineQuery(z.object({ month: id }), ({ ctx, args }) =>
    zql.usageEntries
      .where('workspaceId', ctx.workspaceId)
      .where('month', args.month)
      .whereExists('chat', readableBy(ctx.userId)),
  ),
  budgetAlerts: defineQuery(({ ctx }) =>
    zql.budgetAlerts
      .where('workspaceId', ctx.workspaceId)
      .where(({ or, cmp, exists }) =>
        or(cmp('memberId', ctx.userId), exists('memberships', activeMemberWith(ctx.userId, 'budgets.manage'))),
      ),
  ),
  runtimeHosts: defineQuery(({ ctx }) =>
    zql.runtimeHosts
      .where('workspaceId', ctx.workspaceId)
      .where(({ or, and, cmp, exists }) =>
        or(
          cmp('ownerId', ctx.userId),
          and(cmp('ownerId', 'IS', null), exists('memberships', activeMemberWith(ctx.userId, 'runtimes.manage'))),
        ),
      )
      .where('removedAt', 'IS', null)
      .orderBy('createdAt', 'asc'),
  ),
  machineCounts: defineQuery(({ ctx }) =>
    zql.machineCounts
      .where('workspaceId', ctx.workspaceId)
      .whereExists('memberships', activeMemberWith(ctx.userId, 'runtimes.manage')),
  ),
  runtimes: defineQuery(({ ctx }) =>
    zql.runtimes.where('workspaceId', ctx.workspaceId).whereExists('chat', readableBy(ctx.userId)),
  ),
})
