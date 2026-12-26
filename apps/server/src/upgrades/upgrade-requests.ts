import type { Database } from '@spyria/db/postgres'
import type { Sql as TransactionSql } from '../auth/sessions.ts'

type Sql = Database['$client'] | TransactionSql

export type UpgradeRequest = { version: string; fromVersion: string; requestedAt: string }

export const tryLockUpgradeRequests = async (sql: Sql) => {
  const [row] = await sql<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock(hashtextextended('spyria_upgrade_requests', 0)) as locked`
  return row?.locked === true
}

export const latestUpgradeRequestOf = async (sql: Sql): Promise<UpgradeRequest | undefined> => {
  const [request] = await sql<{ version: string; fromVersion: string; requestedAt: Date }[]>`
    select version, from_version as "fromVersion", requested_at as "requestedAt"
    from spyria_upgrade_requests order by requested_at desc limit 1`
  return request && { ...request, requestedAt: new Date(request.requestedAt).toISOString() }
}

export const recordUpgradeRequest = (sql: Sql, { version, fromVersion }: { version: string; fromVersion: string }) =>
  sql`insert into spyria_upgrade_requests (version, from_version) values (${version}, ${fromVersion})`
