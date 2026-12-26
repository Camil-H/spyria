import type { Database } from '@spyria/db/postgres'
import type { Sql as TransactionSql } from '../auth/sessions.ts'

type Sql = Database['$client'] | TransactionSql

export type UpgradeRequest = {
  id: string
  version: string
  fromVersion: string
  requestedAt: string
  outcome: 'queued' | 'sent' | 'refused'
  refusal: string | null
  sentAt: string | null
}

export const upgradeJobType = 'spyria.upgrade'

export const tryLockUpgradeRequests = async (sql: Sql) => {
  const [row] = await sql<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock(hashtextextended('spyria_upgrade_requests', 0)) as locked`
  return row?.locked === true
}

type UpgradeRequestRow = Omit<UpgradeRequest, 'requestedAt' | 'sentAt'> & { requestedAt: Date; sentAt: Date | null }

const upgradeRequestOfRow = (row: UpgradeRequestRow | undefined): UpgradeRequest | undefined =>
  row && {
    ...row,
    requestedAt: new Date(row.requestedAt).toISOString(),
    sentAt: row.sentAt && new Date(row.sentAt).toISOString(),
  }

export const latestUpgradeRequestOf = async (sql: Sql) => {
  const [row] = await sql<UpgradeRequestRow[]>`
    select id, version, from_version as "fromVersion", requested_at as "requestedAt", outcome, refusal,
      sent_at as "sentAt"
    from spyria_upgrade_requests order by requested_at desc, id desc limit 1`
  return upgradeRequestOfRow(row)
}

export const upgradeRequestOf = async (sql: Sql, id: string) => {
  const [row] = await sql<UpgradeRequestRow[]>`
    select id, version, from_version as "fromVersion", requested_at as "requestedAt", outcome, refusal,
      sent_at as "sentAt"
    from spyria_upgrade_requests where id = ${id}`
  return upgradeRequestOfRow(row)
}

export const queueUpgradeRequest = (
  sql: Sql,
  { workspaceId, version, fromVersion }: { workspaceId: string; version: string; fromVersion: string },
) =>
  sql`
    with request as (
      insert into spyria_upgrade_requests (version, from_version) values (${version}, ${fromVersion}) returning id)
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
    select ${workspaceId}, gen_random_uuid()::text, ${upgradeJobType}, jsonb_build_object('requestId', request.id),
      now(), 0, 'queued'
    from request`

export const markUpgradeRequestSent = (sql: Sql, id: string) =>
  sql`update spyria_upgrade_requests set outcome = 'sent', sent_at = now() where id = ${id} and outcome = 'queued'`

export const markUpgradeRequestRefused = (sql: Sql, id: string, refusal: string) =>
  sql`update spyria_upgrade_requests set outcome = 'refused', refusal = ${refusal} where id = ${id} and outcome = 'queued'`
