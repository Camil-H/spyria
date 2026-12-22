import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as tables from './tables.ts'

export const databaseUrl = process.env.DATABASE_URL ?? 'postgres://spyria:spyria@localhost:5434/spyria'

const poolSettings = {
  max: Number(process.env.DATABASE_POOL_MAX ?? 10),
  idle_timeout: Number(process.env.DATABASE_IDLE_TIMEOUT_SECONDS ?? 60),
  max_lifetime: Number(process.env.DATABASE_MAX_LIFETIME_SECONDS ?? 1800),
}
const connectionOf = (billing: string | undefined) => ({
  application_name: process.env.DATABASE_APPLICATION_NAME ?? 'spyria-server',
  'spyria.billing': billing?.trim() || 'off',
})

export const createDatabase = (url = databaseUrl, billing = process.env.SPYRIA_BILLING) =>
  drizzle({
    client: postgres(url, { onnotice: () => {}, ...poolSettings, connection: connectionOf(billing) }),
    relations: tables.relations,
  })

export type Database = ReturnType<typeof createDatabase>
