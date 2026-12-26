import type { ServerTransaction } from '@rocicorp/zero'
import { type Billing, billingJobTypes, lockPlanLimitsIn, takeSeatIn } from '@spyria/billing/server'
import { type Database, transactWithin } from '@spyria/db/postgres'
import { deleteAbandonedAttachments } from '@spyria/db/server-writes'
import {
  externalGuestRoleId,
  historyJobType,
  type SignedInThrough,
  memberId as toMemberId,
  workspaceId as toWorkspaceId,
  type WorkspaceId,
} from '@spyria/kernel'
import {
  AccountBoundElsewhere,
  displayNameFrom,
  domainOfEmail,
  EmailNotConfirmed,
  joinRefusalOf,
  normalizedEmail,
  OutsideClaimedDomains,
  SignInThroughClaimingProvider,
} from '@spyria/workspace/server'
import type { FindMember, SessionClaims } from './session-tokens.ts'

type LiveSession = SessionClaims & { createdAt: Date }
export type Sql = Parameters<Parameters<Database['$client']['begin']>[1]>[0]

const externalGuestSignInLifetime = '12 hours'

export const openSessions = (
  database: Database,
  userId: string,
  workspaceId?: string,
  providerWorkspaceId: string | null = null,
  userAgent = '',
) =>
  database.$client<LiveSession[]>`
    with opened as (
      insert into sessions (workspace_id, id, user_id, provider_workspace_id, user_agent, signed_in_at,
        created_at, expires_at)
      select workspace_id, gen_random_uuid()::text, user_id, ${providerWorkspaceId}, ${userAgent},
        now(), now(),
        least(
          now() + interval '7 days',
          case when ${providerWorkspaceId}::text is null
            and exists(select 1 from workspace_sso where workspace_sso.workspace_id = memberships.workspace_id)
          then now() + ${externalGuestSignInLifetime}::interval end)
      from memberships where user_id = ${userId} and workspace_id = coalesce(${workspaceId ?? null}::text, workspace_id)
        and removed_at is null
        and provider_opens_workspace(${providerWorkspaceId}::text, memberships.workspace_id, memberships.user_id)
        and exists(select 1 from workspaces where workspaces.workspace_id = memberships.workspace_id
          and workspaces.deleted_at is null and workspaces.suspended_at is null)
      for share of memberships
      returning workspace_id, id, user_id, created_at)
    select opened.workspace_id as "workspaceId", opened.user_id as "userId", opened.id as "sessionId",
      opened.created_at as "createdAt"
    from opened join workspaces using (workspace_id)
    order by workspaces.created_at`

export const findLiveSessions = async (database: Database, sessionIdByWorkspace: [string, string][]) =>
  sessionIdByWorkspace.length === 0
    ? []
    : database.$client<LiveSession[]>`
    select sessions.workspace_id as "workspaceId", sessions.user_id as "userId", sessions.id as "sessionId",
      sessions.created_at as "createdAt"
    from sessions join memberships using (workspace_id, user_id) join workspaces using (workspace_id)
    where memberships.removed_at is null and workspaces.deleted_at is null and workspaces.suspended_at is null
      and (sessions.workspace_id, sessions.id) in (
        select * from unnest(${sessionIdByWorkspace.map(([workspaceId]) => workspaceId)}::text[],
          ${sessionIdByWorkspace.map(([, sessionId]) => sessionId)}::text[]))
      and sessions.expires_at > now()
      and provider_opens_workspace(sessions.provider_workspace_id, sessions.workspace_id, sessions.user_id)
      and not exists(select 1 from member_sign_outs where member_sign_outs.workspace_id = sessions.workspace_id
        and member_sign_outs.user_id = sessions.user_id and member_sign_outs.signed_out_at >= sessions.signed_in_at)
    order by workspaces.created_at`

export const switchableWorkspacesOf = (database: Database, userId: string, liveSessions: readonly SessionClaims[]) =>
  database.$client<{ workspaceId: string; name: string }[]>`
    with live as (
      select * from unnest(${liveSessions.map(({ workspaceId }) => workspaceId)}::text[],
        ${liveSessions.map(({ sessionId }) => sessionId)}::text[]) as live(workspace_id, id)),
    account_session as (
      select 1 from sessions join live using (workspace_id, id) join users on users.id = sessions.user_id
      where sessions.user_id = ${userId} and not sessions.signed_in_with_email_code
        and (sessions.provider_workspace_id is null or exists(select 1 from domain_claims
          where domain_claims.workspace_id = sessions.provider_workspace_id
            and domain_claims.domain = split_part(users.email, '@', 2) and domain_claims.verified_at is not null)))
    select workspaces.workspace_id as "workspaceId", workspaces.name
    from memberships join workspaces using (workspace_id)
    where memberships.user_id = ${userId} and memberships.removed_at is null and workspaces.deleted_at is null
      and (exists(select 1 from account_session) or workspaces.workspace_id in (select workspace_id from live))
    order by workspaces.created_at`

export const suspendedWorkspaceNameOf = async (database: Database, userId: string, workspaceId?: string) =>
  (
    await database.$client<{ name: string }[]>`
      select workspaces.name from memberships join workspaces using (workspace_id)
      where memberships.user_id = ${userId} and memberships.removed_at is null
        and workspaces.suspended_at is not null and workspaces.deleted_at is null
        and workspaces.workspace_id = coalesce(${workspaceId ?? null}::text, workspaces.workspace_id)
      order by workspaces.created_at limit 1`
  )[0]?.name

export const deleteSession = (database: Database, workspaceId: string, sessionId: string) =>
  database.$client`delete from sessions where workspace_id = ${workspaceId} and id = ${sessionId}`

export const findMemberSessions = (database: Database, workspaceId: string, userId: string) =>
  database.$client<{ sessionId: string; userAgent: string; signedInAt: number }[]>`
    select id as "sessionId", user_agent as "userAgent",
      (extract(epoch from created_at) * 1000)::float8 as "signedInAt" from sessions
    where workspace_id = ${workspaceId} and user_id = ${userId} and expires_at > now()
    order by created_at desc`

export const signOutMemberEverywhere = (database: Database, workspaceId: string, userId: string) =>
  database.$client`
    with ended as (delete from sessions where workspace_id = ${workspaceId} and user_id = ${userId})
    insert into member_sign_outs (workspace_id, user_id, signed_out_at) values (${workspaceId}, ${userId}, now())
    on conflict (workspace_id, user_id) do update set signed_out_at = excluded.signed_out_at`

const storedEmailOf = async (sql: Sql | Database['$client'], userId: string) =>
  (await sql<{ email: string }[]>`select email from users where id = ${userId}`)[0]?.email

export const emailOfUser = async (database: Database, userId: string) =>
  (await storedEmailOf(database.$client, userId)) ?? ''

export const findMemberIn =
  (databaseOf: (databaseName: string | undefined) => Database | undefined): FindMember =>
  async ({ workspaceId, userId, sessionId }, databaseName) => {
    const database = databaseOf(databaseName)
    if (!database) return undefined
    const [member] = await database.$client<{ hasLiveSession: boolean; signedInThrough: SignedInThrough }[]>`
      select removed_at is null and session.id is not null and provider_opens_workspace(
          session.provider_workspace_id, memberships.workspace_id, memberships.user_id)
        and not exists(select 1 from workspaces where workspaces.workspace_id = memberships.workspace_id
          and workspaces.suspended_at is not null) as "hasLiveSession",
        case when session.signed_in_with_email_code then 'email code'
          when session.provider_workspace_id is null then 'account'
          when exists(select 1 from domain_claims join users on users.id = memberships.user_id
            where domain_claims.workspace_id = session.provider_workspace_id
              and domain_claims.domain = split_part(users.email, '@', 2) and domain_claims.verified_at is not null)
          then 'claimed domain' else 'workspace sso' end as "signedInThrough"
      from memberships left join lateral (
        select id, provider_workspace_id, signed_in_with_email_code from sessions where sessions.workspace_id = memberships.workspace_id
          and sessions.user_id = memberships.user_id and sessions.id = ${sessionId} and sessions.expires_at > now()
          and not exists(select 1 from member_sign_outs where member_sign_outs.workspace_id = sessions.workspace_id
            and member_sign_outs.user_id = sessions.user_id and member_sign_outs.signed_out_at >= sessions.signed_in_at)
      ) as session on true
      where workspace_id = ${workspaceId} and user_id = ${userId}
        and exists(select 1 from workspaces where workspaces.workspace_id = memberships.workspace_id
          and workspaces.deleted_at is null)`
    return member
  }

export type VerifiedIdentity = {
  confirmedEmail: string | null
  name?: unknown
  issuer: string
  subject: string
  legacySubject?: string
  canBindByEmail: boolean
}
type WorkspaceSignIn = { workspaceId: string; issuer: string; currentSubjectPattern?: string }

export const confirmedEmailOf = ({ confirmedEmail }: VerifiedIdentity) => {
  if (confirmedEmail === null) throw new EmailNotConfirmed()
  return normalizedEmail(confirmedEmail)
}

export const claimedDomainsOf = async (sql: Sql, domain: string, workspaceId: string | null = null) =>
  sql<{ workspaceId: string; domain: string }[]>`
    select workspace_id as "workspaceId", domain from domain_claims join workspaces using (workspace_id)
    where verified_at is not null and workspaces.deleted_at is null
      and (domain = ${domain} or workspace_id = ${workspaceId}::text)`

export const endSessionsNoLongerTrusted = (sql: Sql, workspaceId: string, domain: string) =>
  sql`
    delete from sessions using users
    where users.id = sessions.user_id
      and (sessions.workspace_id = ${workspaceId} or sessions.provider_workspace_id = ${workspaceId}
        or split_part(users.email, '@', 2) = ${domain})
      and not provider_opens_workspace(sessions.provider_workspace_id, sessions.workspace_id, sessions.user_id)`

export const endSessionsOpenedThrough = (sql: Sql, workspaceId: string) =>
  sql`delete from sessions where workspace_id = ${workspaceId} or provider_workspace_id = ${workspaceId}`

type InvitedJoin = { workspaceId: string; workspaceName: string; role: string; invitedBy: string }

const countActiveInsiders = async (sql: Sql, workspaceId: string) =>
  (
    await sql<{ count: number }[]>`
      select count(*)::int as count from memberships
      where workspace_id = ${workspaceId} and removed_at is null and role <> ${externalGuestRoleId}`
  )[0]?.count ?? 0

const planRefusalOfJoin = (sql: Sql, billing: Billing, { workspaceId, workspaceName, role }: InvitedJoin) =>
  transactWithin(sql)(async (tx) =>
    joinRefusalOf(await lockPlanLimitsIn(tx, toWorkspaceId(workspaceId), billing), { role, workspaceName }, () =>
      countActiveInsiders(sql, workspaceId),
    ),
  )

const joinInvitedWorkspaces = async (
  sql: Sql,
  {
    userId,
    email,
    name,
    providerWorkspaceId,
    onlyWorkspaceIds = null,
    billing,
  }: {
    userId: string
    email: string
    name?: unknown
    providerWorkspaceId: string | null
    onlyWorkspaceIds?: readonly string[] | null
    billing: Billing
  },
) => {
  const invitations = await sql<(InvitedJoin & { id: string; accessExpiresAt: Date | null })[]>`
    select workspace_id as "workspaceId", id, role, access_expires_at as "accessExpiresAt", invited_by as "invitedBy",
      (select name from workspaces where workspaces.workspace_id = invitations.workspace_id) as "workspaceName"
    from invitations
    where email = ${email} and revoked_at is null and accepted_at is null and expires_at > now()
      and (${onlyWorkspaceIds}::text[] is null or workspace_id = any(${onlyWorkspaceIds}::text[]))
      and workspace_id in (select workspace_id from workspaces where deleted_at is null and suspended_at is null)
      and provider_opens_workspace(${providerWorkspaceId}::text, invitations.workspace_id, ${userId})
    order by invitations.workspace_id, invitations.id
    for update`
  let firstRefusal: Error | undefined
  for (const invitation of invitations) {
    const refusal = await planRefusalOfJoin(sql, billing, invitation)
    if (refusal) {
      firstRefusal ??= refusal
      continue
    }
    const joined = await sql`
      insert into memberships (workspace_id, user_id, role, display_name, access_expires_at)
      values (${invitation.workspaceId}, ${userId}, ${invitation.role}, ${displayNameFrom({ name, email })},
        ${invitation.accessExpiresAt})
      on conflict (workspace_id, user_id) do update set role = excluded.role, removed_at = null,
        access_expires_at = excluded.access_expires_at
        where memberships.removed_at is not null
      returning user_id`
    await sql`update invitations set accepted_at = now() where workspace_id = ${invitation.workspaceId} and id = ${invitation.id}`
    if (joined.length === 0) continue
    await transactWithin(sql)((tx) =>
      takeSeatIn(tx, toWorkspaceId(invitation.workspaceId), billing, {
        memberId: toMemberId(userId),
        purchasedBy: toMemberId(invitation.invitedBy),
      }),
    )
    await sql`
      insert into workspace_events (workspace_id, id, type, actor_kind, actor_id, payload, created_at)
      values (${invitation.workspaceId}, ${crypto.randomUUID()}, 'member.joined', 'member', ${userId},
        ${JSON.stringify({ memberId: userId, role: invitation.role, invitationId: invitation.id })}::jsonb, now())`
  }
  return firstRefusal
}

export const bindAccountByEmail = async (sql: Sql, { issuer, subject }: VerifiedIdentity, email: string) => {
  const [user] = await sql<{ id: string }[]>`
    insert into users (id, email) values (${crypto.randomUUID()}, ${email})
    on conflict (email) do update set email = excluded.email returning id`
  if (!user) throw new AccountBoundElsewhere(email)
  const [hasAccount] = await sql`select 1 from account_identities where user_id = ${user.id} limit 1`
  if (hasAccount) throw new AccountBoundElsewhere(email)
  const [bound] = await sql<{ userId: string }[]>`
    insert into account_identities (issuer, subject, user_id) values (${issuer}, ${subject}, ${user.id})
    on conflict (issuer, subject) do update set issuer = excluded.issuer
    returning user_id as "userId"`
  return bound?.userId
}

export const signInWithAccount = (database: Database, identity: VerifiedIdentity, billing: Billing) =>
  database.$client.begin(async (sql) => {
    const [bound] = await sql<{ userId: string }[]>`
      select user_id as "userId" from account_identities
      where issuer = ${identity.issuer} and subject = ${identity.subject}`
    const email = confirmedEmailOf(identity)
    if ((await claimedDomainsOf(sql, domainOfEmail(email))).length > 0) throw new SignInThroughClaimingProvider(email)
    const userId =
      bound?.userId ?? (identity.canBindByEmail ? await bindAccountByEmail(sql, identity, email) : undefined)
    if (!userId) return { email }
    const joinRefusal = await joinInvitedWorkspaces(sql, {
      userId,
      email,
      name: identity.name,
      providerWorkspaceId: null,
      billing,
    })
    return { userId, email, joinRefusal }
  })

export const signInWithGuestEmailCode = (
  database: Database,
  email: string,
  workspaceIds: readonly string[],
  billing: Billing,
) =>
  database.$client.begin(async (sql) => {
    const [user] = await sql<{ id: string }[]>`
      insert into users (id, email) values (${crypto.randomUUID()}, ${email})
      on conflict (email) do update set email = excluded.email returning id`
    if (!user) return undefined
    const joinRefusal = await joinInvitedWorkspaces(sql, {
      userId: user.id,
      email,
      providerWorkspaceId: null,
      onlyWorkspaceIds: workspaceIds,
      billing,
    })
    return { userId: user.id, joinRefusal }
  })

export const markGuestEmailCodeSignIns = (database: Database, sessions: readonly SessionClaims[]) =>
  database.$client`
    with marked as (
      update sessions set signed_in_with_email_code = true
      where (workspace_id, id) in (select * from unnest(${sessions.map(({ workspaceId }) => workspaceId)}::text[],
        ${sessions.map(({ sessionId }) => sessionId)}::text[]))
      returning workspace_id, user_id)
    insert into workspace_events (workspace_id, id, type, actor_kind, actor_id, payload, created_at)
    select workspace_id, gen_random_uuid()::text, 'member.signed_in', 'member', user_id,
      jsonb_build_object('memberId', user_id, 'method', 'email_code'), now()
    from marked`

const bindMemberByEmail = async (
  sql: Sql,
  { workspaceId, issuer, currentSubjectPattern }: WorkspaceSignIn,
  email: string,
  isTrusted: boolean,
) => {
  const [candidate] = await sql<{ id: string; isMember: boolean; isBound: boolean }[]>`
    select users.id,
      exists(select 1 from memberships where memberships.workspace_id = ${workspaceId}
        and memberships.user_id = users.id and memberships.removed_at is null) as "isMember",
      exists(select 1 from identities join memberships on memberships.workspace_id = identities.workspace_id
          and memberships.user_id = identities.user_id and memberships.removed_at is null
        where identities.workspace_id = ${workspaceId} and identities.issuer = ${issuer} and identities.user_id = users.id
        and (${currentSubjectPattern ?? null}::text is null or identities.subject ~ ${currentSubjectPattern ?? null})) as "isBound"
    from users where email = ${email}`
  const [invitation] = await sql`
    select 1 from invitations where email = ${email} and revoked_at is null and accepted_at is null
      and expires_at > now() and (workspace_id = ${workspaceId} or ${isTrusted})`
  if (candidate?.isBound) return undefined
  if (candidate && (candidate.isMember || invitation || isTrusted)) return candidate.id
  if (!invitation) return undefined
  const [created] = await sql<{ id: string }[]>`
    insert into users (id, email) values (${crypto.randomUUID()}, ${email}) returning id`
  return created?.id
}

export const signInThroughWorkspace = (
  database: Database,
  signIn: WorkspaceSignIn,
  identity: VerifiedIdentity,
  billing: Billing,
) => {
  const { workspaceId, issuer } = signIn
  const { subject, legacySubject = subject } = identity
  return database.$client.begin(async (sql) => {
    const [bound] = await sql<{ userId: string }[]>`
      select user_id as "userId" from identities
      where workspace_id = ${workspaceId} and issuer = ${issuer} and subject in (${subject}, ${legacySubject})
      order by subject = ${subject} desc limit 1`
    const email = confirmedEmailOf(identity)
    const claims = await claimedDomainsOf(sql, domainOfEmail(email), workspaceId)
    const isTrusted = claims.some((claim) => claim.workspaceId === workspaceId && claim.domain === domainOfEmail(email))
    if (!isTrusted && claims.some((claim) => claim.workspaceId === workspaceId)) throw new OutsideClaimedDomains(email)
    const userId =
      bound?.userId ?? (identity.canBindByEmail ? await bindMemberByEmail(sql, signIn, email, isTrusted) : undefined)
    if (!userId) return { email }
    const joinRefusal = await joinInvitedWorkspaces(sql, {
      userId,
      email,
      name: identity.name,
      providerWorkspaceId: workspaceId,
      billing,
    })
    await sql`
      insert into identities (workspace_id, issuer, subject, user_id)
      select workspace_id, ${issuer}, ${subject}, user_id from memberships
      where workspace_id = ${workspaceId} and user_id = ${userId} and removed_at is null
      on conflict do nothing`
    return { userId, email, joinRefusal }
  })
}

const enqueueSweepStatement = `
  insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
  select workspace_id, gen_random_uuid()::text, sweep.type, '{}'::jsonb, now() + $2::interval, 0, 'queued'
  from workspaces cross join unnest($3::text[]) as sweep(type) where workspace_id = coalesce($1::text, workspace_id)
    and deleted_at is null
    and not exists(select 1 from jobs where jobs.workspace_id = workspaces.workspace_id and jobs.type = sweep.type
      and (jobs.state = 'running' or jobs.state = 'failed' and jobs.finished_at > now() - interval '1 hour'))
  on conflict do nothing`

export const recurringJobTypes = [
  'sessions.sweep',
  'runtime.sweep',
  'agent.sweep',
  'usage.sync',
  'audit.sweep',
  historyJobType,
  billingJobTypes.sweep,
]

export const enqueueSweeps = (database: Database, workspaceId: string | null = null) =>
  database.$client.unsafe(enqueueSweepStatement, [workspaceId, '0 seconds', recurringJobTypes])

export const sessionJobs = {
  'sessions.sweep': async (tx: ServerTransaction, workspaceId: WorkspaceId) => {
    await tx.dbTransaction.query(
      `delete from sessions where workspace_id = $1
       and (expires_at < now() or not provider_opens_workspace(provider_workspace_id, workspace_id, user_id))`,
      [workspaceId],
    )
    await tx.dbTransaction.query(`delete from guest_email_codes where workspace_id = $1 and expires_at < now()`, [
      workspaceId,
    ])
    await tx.dbTransaction.query(
      `delete from jobs where workspace_id = $1 and state = 'done' and coalesce(finished_at, run_at) < now() - interval '1 day'`,
      [workspaceId],
    )
    await tx.dbTransaction.query(
      `delete from github_webhook_deliveries where workspace_id = $1 and received_at < now() - interval '7 days'`,
      [workspaceId],
    )
    await deleteAbandonedAttachments(tx, workspaceId)
    await tx.dbTransaction.query(enqueueSweepStatement, [workspaceId, '1 day', ['sessions.sweep']])
  },
}

export const hasPendingGuestInvite = async (database: Database, email: string) =>
  (
    await database.$client`
      select 1 from invitations where email = ${email} and role = ${externalGuestRoleId}
        and revoked_at is null and accepted_at is null and expires_at > now() limit 1`
  ).length > 0
