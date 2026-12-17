import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import type { Database } from '@spyria/db/postgres'
import {
  enqueueJob,
  scheduleWorkspaceDeletion,
  workspaceHaltJobType,
  workspacePurgeJobType,
} from '@spyria/db/server-writes'
import { schema } from '@spyria/db/zero'

export type InstanceWorkspace = {
  id: string
  name: string
  createdAt: Date
  memberCount: number
  signIn: 'account' | 'google' | 'microsoft' | 'oidc'
  signInIssuer: string | null
  claimedDomains: string[]
  isBeingRemoved: boolean
}
export type WorkspaceRemoval =
  | { status: 'removed'; releasedDomains: string[] }
  | { status: 'not_found' }
  | { status: 'name_mismatch' }

const operatorActorId = 'operator'

export const listInstanceWorkspaces = (sql: Database['$client']) =>
  sql<InstanceWorkspace[]>`
    select workspaces.workspace_id as id, workspaces.name, workspaces.created_at as "createdAt",
      (select count(*)::int from memberships
        where memberships.workspace_id = workspaces.workspace_id and memberships.removed_at is null) as "memberCount",
      coalesce(workspace_sso.preset, 'account') as "signIn",
      workspace_sso.issuer as "signInIssuer",
      array(select domain from domain_claims where domain_claims.workspace_id = workspaces.workspace_id
        and domain_claims.verified_at is not null order by domain) as "claimedDomains",
      workspaces.deleted_at is not null as "isBeingRemoved"
    from workspaces left join workspace_sso using (workspace_id)
    order by workspaces.created_at, workspaces.workspace_id`

export const workspaceExists = async (sql: Database['$client'], workspaceId: string) =>
  (await sql`select 1 from workspaces where workspace_id = ${workspaceId}`).length > 0

export const removeWorkspaceByOperator = (
  database: Database,
  { workspaceId, confirmedName }: { workspaceId: string; confirmedName: string },
): Promise<WorkspaceRemoval> =>
  zeroDrizzle(schema, database).transaction(async (tx) => {
    const query = <Row>(statement: string, parameters: unknown[]) =>
      tx.dbTransaction.query(statement, parameters) as unknown as Promise<Iterable<Row>>
    const [workspace] = [
      ...(await query<{ name: string; isDeleted: boolean }>(
        'select name, deleted_at is not null as "isDeleted" from workspaces where workspace_id = $1 for update',
        [workspaceId],
      )),
    ]
    if (!workspace) return { status: 'not_found' }
    if (workspace.name !== confirmedName) return { status: 'name_mismatch' }
    const releasedDomains = [
      ...(await query<{ domain: string }>('delete from domain_claims where workspace_id = $1 returning domain', [
        workspaceId,
      ])),
    ]
      .map(({ domain }) => domain)
      .sort()
    if (workspace.isDeleted) {
      await query('update workspaces set purge_at = now() where workspace_id = $1', [workspaceId])
      await query(
        `update jobs set run_at = now() where workspace_id = $1 and state = 'queued' and type = any($2::text[])`,
        [workspaceId, [workspacePurgeJobType, workspaceHaltJobType]],
      )
    } else {
      const purgeAt = Date.now()
      await scheduleWorkspaceDeletion(tx, workspaceId, purgeAt)
      await enqueueJob(tx, {
        workspaceId,
        type: workspaceHaltJobType,
        payload: { actorId: operatorActorId },
        delayMilliseconds: 0,
      })
      await enqueueJob(tx, {
        workspaceId,
        type: workspacePurgeJobType,
        payload: { stage: 'release', actorId: operatorActorId },
        delayMilliseconds: 0,
      })
      await query(
        `insert into workspace_events (workspace_id, id, type, actor_kind, actor_id, payload, created_at)
         values ($1, $2, 'workspace.deleted', 'system', $3, $4::jsonb, now())`,
        [
          workspaceId,
          crypto.randomUUID(),
          operatorActorId,
          JSON.stringify({ purgeAt: new Date(purgeAt).toISOString() }),
        ],
      )
    }
    return { status: 'removed', releasedDomains }
  })
