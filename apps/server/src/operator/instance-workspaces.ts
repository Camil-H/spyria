import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import type { Database } from '@spyria/db/postgres'
import { workspaceHaltJobType, workspacePurgeJobType } from '@spyria/db/server-writes'
import { schema } from '@spyria/db/zero'
import { workspaceId as toWorkspaceId } from '@spyria/kernel'
import { closeWorkspaceByOperatorIn, haltAfterJobLeaseMilliseconds } from '@spyria/workspace/server'
import type { Sql as TransactionSql } from '../auth/sessions.ts'
import { archiveCountsOf, isSameArchiveCounts } from './workspace-archive.ts'

type Sql = Database['$client']
export type InstanceWorkspace = {
  id: string
  name: string
  createdAt: Date
  memberCount: number
  signIn: 'account' | 'google' | 'microsoft' | 'oidc'
  signInIssuer: string | null
  claimedDomains: string[]
  isBeingRemoved: boolean
  machineHours: number
}
type NamedWorkspace = { workspaceId: string; confirmedName: string }
type ArchivedWorkspace = NamedWorkspace & { archivedCounts: unknown }
type Refusal = { status: 'not_found' } | { status: 'name_mismatch' }
export type WorkspaceClosing = { status: 'closed' } | Refusal
export type WorkspacePurge =
  | { status: 'purging'; releasedDomains: string[]; purgeAt: Date }
  | Refusal
  | { status: 'not_closed' }
  | { status: 'archive_incomplete' }
export type ArchiveReadiness = 'ready' | 'not_found' | 'not_closed' | 'stopping' | 'purge_started'

export const listInstanceWorkspaces = (sql: Sql) =>
  sql<InstanceWorkspace[]>`
    select workspaces.workspace_id as id, workspaces.name, workspaces.created_at as "createdAt",
      (select count(*)::int from memberships
        where memberships.workspace_id = workspaces.workspace_id and memberships.removed_at is null) as "memberCount",
      coalesce(workspace_sso.preset, 'account') as "signIn",
      workspace_sso.issuer as "signInIssuer",
      array(select domain from domain_claims where domain_claims.workspace_id = workspaces.workspace_id
        and domain_claims.verified_at is not null order by domain) as "claimedDomains",
      workspaces.deleted_at is not null as "isBeingRemoved",
      (select coalesce(sum(extract(epoch from coalesce(stopped_at, now()) - greatest(started_at, month_start)) / 3600), 0)::float8
        from created_host_periods, (select date_trunc('month', now() at time zone 'utc') at time zone 'utc' as month_start) as month
        where created_host_periods.workspace_id = workspaces.workspace_id
          and coalesce(stopped_at, now()) > month_start) as "machineHours"
    from workspaces left join workspace_sso using (workspace_id)
    order by workspaces.created_at, workspaces.workspace_id`

export const archiveReadinessOf = async (sql: Sql, workspaceId: string): Promise<ArchiveReadiness> => {
  const [workspace] = await sql<{ isDeleted: boolean; isPurgeDue: boolean; isStopping: boolean }[]>`
    select deleted_at is not null as "isDeleted", coalesce(purge_at <= now(), false) as "isPurgeDue",
      exists(select 1 from jobs where jobs.workspace_id = workspaces.workspace_id
        and jobs.type = ${workspaceHaltJobType} and jobs.state in ('queued', 'running')) as "isStopping"
    from workspaces where workspace_id = ${workspaceId}`
  if (!workspace) return 'not_found'
  if (!workspace.isDeleted) return 'not_closed'
  if (workspace.isPurgeDue) return 'purge_started'
  return workspace.isStopping ? 'stopping' : 'ready'
}

const lockNamedWorkspace = async (
  sql: TransactionSql,
  { workspaceId, confirmedName }: NamedWorkspace,
): Promise<Refusal | { status: 'locked'; isDeleted: boolean }> => {
  const [workspace] = await sql<{ name: string; isDeleted: boolean }[]>`
    select name, deleted_at is not null as "isDeleted" from workspaces where workspace_id = ${workspaceId} for update`
  if (!workspace) return { status: 'not_found' }
  if (workspace.name !== confirmedName) return { status: 'name_mismatch' }
  return { status: 'locked', isDeleted: workspace.isDeleted }
}

export const closeWorkspaceByOperator = (database: Database, named: NamedWorkspace): Promise<WorkspaceClosing> =>
  zeroDrizzle(schema, database).transaction(async (tx) => {
    const [workspace] = [
      ...((await tx.dbTransaction.query('select name from workspaces where workspace_id = $1 for update', [
        named.workspaceId,
      ])) as unknown as Iterable<{ name: string }>),
    ]
    if (!workspace) return { status: 'not_found' }
    if (workspace.name !== named.confirmedName) return { status: 'name_mismatch' }
    await closeWorkspaceByOperatorIn(tx, toWorkspaceId(named.workspaceId))
    return { status: 'closed' }
  })

export const purgeClosedWorkspace = (
  database: Database,
  { archivedCounts, ...named }: ArchivedWorkspace,
): Promise<WorkspacePurge> =>
  database.$client.begin(async (sql) => {
    const locked = await lockNamedWorkspace(sql, named)
    if (locked.status !== 'locked') return locked
    if (!locked.isDeleted) return { status: 'not_closed' }
    if (!isSameArchiveCounts(archivedCounts, await archiveCountsOf(sql, named.workspaceId)))
      return { status: 'archive_incomplete' }
    const releasedDomains = (
      await sql<{ domain: string }[]>`
        delete from domain_claims where workspace_id = ${named.workspaceId} returning domain`
    )
      .map(({ domain }) => domain)
      .sort()
    const [{ purgeAt = new Date() } = {}] = await sql<{ purgeAt: Date }[]>`
      update workspaces
      set purge_at = greatest(now(), deleted_at + make_interval(secs => ${haltAfterJobLeaseMilliseconds / 1000}))
      where workspace_id = ${named.workspaceId} returning purge_at as "purgeAt"`
    await sql`
      update jobs set run_at = workspaces.purge_at from workspaces
      where workspaces.workspace_id = jobs.workspace_id and jobs.workspace_id = ${named.workspaceId}
        and jobs.state = 'queued' and jobs.type = ${workspacePurgeJobType}`
    return { status: 'purging', releasedDomains, purgeAt }
  })
