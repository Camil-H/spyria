import type { ServerTransaction } from '@rocicorp/zero'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import { setWorkspacePlanByOperatorIn, type WorkspacePlan, type WorkspacePlanName } from '@spyria/billing/server'
import type { Database } from '@spyria/db/postgres'
import { workspaceHaltJobType, workspacePurgeJobType } from '@spyria/db/server-writes'
import { schema } from '@spyria/db/zero'
import { workspaceId as toWorkspaceId } from '@spyria/kernel'
import {
  closeWorkspaceByOperatorIn,
  haltAfterJobLeaseMilliseconds,
  resumeWorkspaceByOperatorIn,
  suspendWorkspaceByOperatorIn,
  type WorkspaceSuspension,
} from '@spyria/workspace/server'
import { enqueueSweeps, type Sql as TransactionSql } from '../auth/sessions.ts'
import { type ArchiveReference, recordOperatorAction, recordOperatorActionIn } from './operator-log.ts'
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
  isSuspended: boolean
  machineHours: number
  plan: WorkspacePlanName | 'grandfathered'
  includedRuntimeHours: WorkspacePlan['includedRuntimeHours']
  createdThrough: 'first-workspace' | 'operator-link' | 'self-serve'
}
type NamedWorkspace = { workspaceId: string; confirmedName: string }
type ArchivedWorkspace = NamedWorkspace & { archivedCounts: unknown; archive: ArchiveReference }
type Refusal = { status: 'not_found' } | { status: 'name_mismatch' }
export type WorkspaceClosing = { status: 'closed' } | Refusal
export type WorkspaceSuspending = { status: WorkspaceSuspension } | Refusal
export type WorkspaceResuming = { status: 'resumed' | 'not_suspended' | 'being_removed' } | Refusal
export type WorkspacePlanSetting = { status: 'set'; plan: WorkspacePlan } | { status: 'being_removed' } | Refusal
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
      workspaces.suspended_at is not null as "isSuspended",
      (select coalesce(sum(extract(epoch from coalesce(stopped_at, now()) - greatest(started_at, month_start)) / 3600), 0)::float8
        from created_host_periods, (select date_trunc('month', now() at time zone 'utc') at time zone 'utc' as month_start) as month
        where created_host_periods.workspace_id = workspaces.workspace_id
          and coalesce(stopped_at, now()) > month_start) as "machineHours",
      coalesce(workspace_plans.plan, 'grandfathered') as plan,
      workspace_plans.included_runtime_hours as "includedRuntimeHours",
      case
        when workspace_plans.self_serve_creator_id is not null then 'self-serve'
        when workspaces.created_at = (select min(created_at) from workspaces) then 'first-workspace'
        else 'operator-link'
      end as "createdThrough"
    from workspaces left join workspace_sso using (workspace_id) left join workspace_plans using (workspace_id)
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

const lockedNameIn = async (tx: ServerTransaction, workspaceId: string) => {
  const [workspace] = [
    ...((await tx.dbTransaction.query(
      'select name, deleted_at is not null as "isDeleted" from workspaces where workspace_id = $1 for no key update',
      [workspaceId],
    )) as unknown as Iterable<{ name: string; isDeleted: boolean }>),
  ]
  return workspace
}

export const closeWorkspaceByOperator = (database: Database, named: NamedWorkspace): Promise<WorkspaceClosing> =>
  zeroDrizzle(schema, database).transaction(async (tx) => {
    const workspace = await lockedNameIn(tx, named.workspaceId)
    if (!workspace) return { status: 'not_found' }
    if (workspace.name !== named.confirmedName) return { status: 'name_mismatch' }
    if (workspace.isDeleted) return { status: 'closed' }
    await closeWorkspaceByOperatorIn(tx, toWorkspaceId(named.workspaceId))
    await recordOperatorActionIn(tx.dbTransaction, { action: 'closed', workspaceId: named.workspaceId })
    return { status: 'closed' }
  })

export const suspendWorkspaceByOperator = (database: Database, named: NamedWorkspace): Promise<WorkspaceSuspending> =>
  zeroDrizzle(schema, database).transaction(async (tx) => {
    const workspace = await lockedNameIn(tx, named.workspaceId)
    if (!workspace) return { status: 'not_found' }
    if (workspace.name !== named.confirmedName) return { status: 'name_mismatch' }
    const status = await suspendWorkspaceByOperatorIn(tx, toWorkspaceId(named.workspaceId))
    if (status === 'suspended')
      await recordOperatorActionIn(tx.dbTransaction, { action: 'suspended', workspaceId: named.workspaceId })
    return { status }
  })

export const resumeWorkspaceByOperator = async (
  database: Database,
  named: NamedWorkspace,
): Promise<WorkspaceResuming> => {
  const resuming = await zeroDrizzle(schema, database).transaction(async (tx): Promise<WorkspaceResuming> => {
    const workspace = await lockedNameIn(tx, named.workspaceId)
    if (!workspace) return { status: 'not_found' }
    if (workspace.name !== named.confirmedName) return { status: 'name_mismatch' }
    const status = await resumeWorkspaceByOperatorIn(tx, toWorkspaceId(named.workspaceId))
    if (status === 'resumed')
      await recordOperatorActionIn(tx.dbTransaction, { action: 'resumed', workspaceId: named.workspaceId })
    return { status }
  })
  if (resuming.status === 'resumed') await enqueueSweeps(database, named.workspaceId)
  return resuming
}

export const setWorkspacePlanByOperator = (
  database: Database,
  named: NamedWorkspace,
  plan: unknown,
): Promise<WorkspacePlanSetting> =>
  zeroDrizzle(schema, database).transaction(async (tx) => {
    const workspace = await lockedNameIn(tx, named.workspaceId)
    if (!workspace) return { status: 'not_found' }
    if (workspace.name !== named.confirmedName) return { status: 'name_mismatch' }
    if (workspace.isDeleted) return { status: 'being_removed' }
    const chosen = await setWorkspacePlanByOperatorIn(tx, toWorkspaceId(named.workspaceId), plan)
    await recordOperatorActionIn(tx.dbTransaction, { action: 'plan_set', workspaceId: named.workspaceId, plan: chosen })
    return { status: 'set', plan: chosen }
  })

export const purgeClosedWorkspace = (
  database: Database,
  { archivedCounts, archive, ...named }: ArchivedWorkspace,
): Promise<WorkspacePurge> =>
  database.$client.begin(async (sql) => {
    const locked = await lockNamedWorkspace(sql, named)
    if (locked.status !== 'locked') return locked
    if (!locked.isDeleted) return { status: 'not_closed' }
    const counts = await archiveCountsOf(sql, named.workspaceId)
    if (!isSameArchiveCounts(archivedCounts, counts)) return { status: 'archive_incomplete' }
    await recordOperatorAction(sql, {
      action: 'removed',
      workspaceId: named.workspaceId,
      archive: { ...archive, counts },
    })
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
