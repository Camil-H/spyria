import { afterAll, expect, test } from 'bun:test'
import { getTableName } from 'drizzle-orm'
import { schema } from '../zero.ts'
import { allTables } from './seed.ts'
import { createTestDatabase, databaseDropTimeoutMilliseconds, migrateDatabase } from './testing.ts'

const emptyDatabase = await createTestDatabase('template0')
afterAll(() => emptyDatabase.drop(), databaseDropTimeoutMilliseconds)

const publicTableNames = async (condition: string) => {
  const rows = await emptyDatabase.database.$client.unsafe<{ table_name: string }[]>(
    `select table_name from information_schema.tables where table_schema = 'public' ${condition} order by table_name`,
  )
  return rows.map((row) => row.table_name)
}

test('migrations apply from scratch and create every table of the schema', async () => {
  await migrateDatabase(emptyDatabase.database)
  expect(await publicTableNames('')).toEqual(allTables.map((table) => getTableName(table)).sort())
})

test('every table except the instance tables, users, account_identities, workspace_links, operator_log and spyria_upgrade_requests, carries a non-null workspace_id', async () => {
  expect(
    await publicTableNames(
      `and table_name not in (select table_name from information_schema.columns where table_schema = 'public' and column_name = 'workspace_id' and is_nullable = 'NO')`,
    ),
  ).toEqual(['account_identities', 'operator_log', 'spyria_upgrade_requests', 'users', 'workspace_links'])
})

test('the zero publication replicates exactly the tables and columns of the Zero schema', async () => {
  const published = await emptyDatabase.database.$client<{ tablename: string; attnames: string[] }[]>`
    select tablename, attnames from pg_publication_tables where pubname = 'spyria_zero' order by tablename`
  const replicated = Object.values(schema.tables).map((table) => ({
    tablename: 'serverName' in table ? table.serverName : table.name,
    attnames: Object.entries(table.columns).map(([name, column]) =>
      'serverName' in column ? column.serverName : name,
    ),
  }))
  const sortedColumns = (tables: { tablename: string; attnames: string[] }[]) =>
    tables
      .map(({ tablename, attnames }) => ({ tablename, attnames: attnames.toSorted() }))
      .toSorted((first, second) => first.tablename.localeCompare(second.tablename))
  expect(sortedColumns(published)).toEqual(sortedColumns(replicated))
})

test('the operator log keeps every row as it was written', async () => {
  const sql = emptyDatabase.database.$client
  await sql`
    insert into operator_log (action, target_workspace_id, target_workspace_name) values ('erased', 'workspace-acme', 'Acme')`
  const refusalOf = (statement: Promise<unknown>) =>
    statement.then(
      () => '',
      (error: Error) => error.message,
    )
  expect(await refusalOf(sql`update operator_log set target_workspace_name = 'Other'`)).toContain('append-only')
  expect(await refusalOf(sql`delete from operator_log`)).toContain('append-only')
  expect([...(await sql`select target_workspace_name from operator_log`)]).toEqual([{ target_workspace_name: 'Acme' }])
})

test('a workspace plan is starter, team or enterprise, and only Enterprise holds included runtime hours', async () => {
  const sql = emptyDatabase.database.$client
  await sql`insert into users (id, email) values ('user-plans', 'plans@example.com')`
  await sql`
    insert into workspaces (workspace_id, name, created_by, created_at) values ('workspace-plans', 'Plans', 'user-plans', now())`
  const refusalOf = (statement: Promise<unknown>) =>
    statement.then(
      () => '',
      (error: Error) => error.message,
    )
  const planOf = (plan: string, hours: string | null) =>
    sql`
      insert into workspace_plans (workspace_id, plan, included_runtime_hours, changed_at)
      values ('workspace-plans', ${plan}, ${hours}::jsonb, now())`
  expect(await refusalOf(planOf('free', null))).toContain('workspace_plans_plan')
  expect(await refusalOf(planOf('team', '{"small":1,"medium":1,"large":1}'))).toContain(
    'workspace_plans_included_runtime_hours',
  )
  expect(await refusalOf(planOf('enterprise', '{"small":1,"medium":1,"large":1}'))).toBe('')
})

test('the operator log holds a plan exactly on the rows that set one', async () => {
  const sql = emptyDatabase.database.$client
  const logged = (action: string, plan: string | null) =>
    sql`
      insert into operator_log (action, target_workspace_id, target_workspace_name, plan)
      values (${action}, 'workspace-acme', 'Acme', ${plan}::jsonb)`.then(
      () => '',
      (error: Error) => error.message,
    )
  const plan = '{"plan":"team","includedRuntimeHours":null}'
  expect(await logged('plan_set', null)).toContain('operator_log_plan_set')
  expect(await logged('suspended', plan)).toContain('operator_log_plan_set')
  expect(await logged('plan_set', plan)).toBe('')
})
