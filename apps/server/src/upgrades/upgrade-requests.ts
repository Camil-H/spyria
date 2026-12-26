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
}

export const upgradeJobType = 'spyria.upgrade'
export const notTakenMessage = 'Spyria could not hand the upgrade over: try again'
const handOverWindowMilliseconds = 10 * 60_000

export const isHandOverOver = (request: UpgradeRequest, now: number) =>
  now - Date.parse(request.requestedAt) >= handOverWindowMilliseconds

export const tryLockUpgradeRequests = async (sql: Sql) => {
  const [row] = await sql<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock(hashtextextended('spyria_upgrade_requests', 0)) as locked`
  return row?.locked === true
}

const upgradeRequestsWhere = async (sql: Sql, id: string | null) => {
  const [request] = await sql<(Omit<UpgradeRequest, 'requestedAt'> & { requestedAt: Date })[]>`
    select id, version, from_version as "fromVersion", requested_at as "requestedAt", outcome, refusal
    from spyria_upgrade_requests where ${id}::text is null or id = ${id}
    order by requested_at desc, id desc limit 1`
  return request && { ...request, requestedAt: new Date(request.requestedAt).toISOString() }
}

export const latestUpgradeRequestOf = (sql: Sql): Promise<UpgradeRequest | undefined> => upgradeRequestsWhere(sql, null)

export const upgradeRequestOf = (sql: Sql, id: string): Promise<UpgradeRequest | undefined> =>
  upgradeRequestsWhere(sql, id)

export const queueUpgradeRequest = async (
  sql: Sql,
  { workspaceId, version, fromVersion }: { workspaceId: string; version: string; fromVersion: string },
) => {
  const [request] = await sql<{ id: string }[]>`
    insert into spyria_upgrade_requests (version, from_version) values (${version}, ${fromVersion}) returning id`
  if (!request) throw new Error('The upgrade request was not recorded')
  await sql`
    insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
    values (${workspaceId}, gen_random_uuid()::text, ${upgradeJobType}, ${JSON.stringify({ requestId: request.id })}::jsonb,
      now(), 0, 'queued')`
}

export const markUpgradeRequestSent = (sql: Sql, id: string) =>
  sql`update spyria_upgrade_requests set outcome = 'sent' where id = ${id} and outcome = 'queued'`

export const markUpgradeRequestRefused = (sql: Sql, id: string, refusal: string) =>
  sql`update spyria_upgrade_requests set outcome = 'refused', refusal = ${refusal} where id = ${id} and outcome = 'queued'`
