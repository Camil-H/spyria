import { billingOf } from '@spyria/billing/server'
import { createDatabase, type Database } from '@spyria/db/postgres'
import { databaseUrlOf } from '@spyria/db/testing'
import { organizationsOf } from '@spyria/workspace/server'
import { createApp } from '../app.ts'
import { createSmtpMailer } from '../mail/mailer.ts'
import { serverWebSocket } from '../runtime-hosts/gateway.ts'
import { startFakeSmtp } from './fake-smtp.ts'
import { serveWithLifecycleLogs } from './process-lifecycle.ts'
import { testAuthSettings, testSecretsKeyring } from './testing.ts'

const port = Number(process.env.PORT ?? 3102)
const databaseByName = new Map<string, Database>()
const databaseNamed = (databaseName: string) => {
  const known = databaseByName.get(databaseName)
  if (known) return known
  const database = createDatabase(databaseUrlOf(databaseName))
  databaseByName.set(databaseName, database)
  return database
}

const txtRecordsByDomain = new Map<string, string[][]>()
const smtp = startFakeSmtp()

const app = createApp({
  database: createDatabase(databaseUrlOf('postgres')),
  ...testAuthSettings,
  appOrigin: process.env.SPYRIA_APP_ORIGIN ?? 'http://localhost:5191',
  oidc: { ...testAuthSettings.oidc, redirectUri: `http://localhost:${port}/auth/callback` },
  authMode: 'sso',
  secretsKeyring: testSecretsKeyring,
  organizations: organizationsOf(process.env.SPYRIA_ORGANIZATIONS),
  billing: billingOf(process.env.SPYRIA_BILLING),
  testDatabaseByName: databaseNamed,
  instanceSignInApps: {
    oidc: { issuer: testAuthSettings.oidc.issuer, clientId: 'spyria-sso', clientSecret: 'spyria-sso-e2e-secret' },
  },
  resolveTxt: async (domain) => txtRecordsByDomain.get(domain) ?? [],
  mailer: createSmtpMailer({ smtpUrl: `smtp://127.0.0.1:${smtp.port}`, from: 'Spyria <no-reply@spyria.test>' }),
})
  .post('/test/txt-records', async (context) => {
    const { domain, record } = await context.req.json<{ domain: string; record: string }>()
    txtRecordsByDomain.set(domain, [...(txtRecordsByDomain.get(domain) ?? []), [record]])
    return context.body(null, 204)
  })
  .get('/test/mails', (context) => context.json(smtp.mails.filter(({ to }) => to === context.req.query('to'))))

serveWithLifecycleLogs('sso_test_server', port, () =>
  Bun.serve({ port, hostname: '0.0.0.0', idleTimeout: 0, fetch: app.fetch, websocket: serverWebSocket }),
)
