import { afterAll, expect, test } from 'bun:test'
import { createTestDatabase, databaseDropTimeoutMilliseconds } from '@spyria/db/testing'

const settings = await Bun.file(new URL('../../../deploy/tofu/modules/shared/settings/main.tf', import.meta.url)).text()
const zeroPublicationReference = /\$\{local\.zero_publication\}/g
const zeroReadyQuery = (settings.match(/zero_ready_query = "(.*)"\n/)?.[1] ?? '').replace(
  zeroPublicationReference,
  'spyria_zero',
)
const testDatabase = await createTestDatabase()
afterAll(() => testDatabase.drop(), databaseDropTimeoutMilliseconds)

class RolledBack extends Error {}

const isReadyFor = async (grantRoles: string) => {
  let rows: unknown[] = []
  await testDatabase.database.$client
    .begin(async (transaction) => {
      await transaction.unsafe(grantRoles)
      await transaction.unsafe('set local role spyria_main')
      rows = await transaction.unsafe(zeroReadyQuery)
      throw new RolledBack()
    })
    .catch((error: unknown) => {
      if (!(error instanceof RolledBack)) throw error
    })
  return rows.length === 1
}

test.each([
  [
    'on AWS, the main user of RDS replicates through rds_superuser, a member of rds_replication',
    'create role rds_replication nologin; create role rds_superuser_of_test nologin in role rds_replication; create role spyria_main login in role rds_superuser_of_test',
    true,
  ],
  [
    'on Azure and Google Cloud, the main user is granted the replication right itself',
    'create role spyria_main login replication',
    true,
  ],
  ['a user who may not replicate', 'create role rds_replication nologin; create role spyria_main login', false],
])('zero-cache starts once the migrations made its publication and %s', async (_, grantRoles, isReady) => {
  expect(zeroReadyQuery).toContain('pg_publication')
  expect(await isReadyFor(grantRoles)).toBe(isReady)
})
