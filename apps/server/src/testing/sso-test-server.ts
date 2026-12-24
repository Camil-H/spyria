import { billingOf } from '@spyria/billing/server'
import { createDatabase, type Database } from '@spyria/db/postgres'
import { databaseUrlOf } from '@spyria/db/testing'
import { legalLinksOf, organizationsOf } from '@spyria/workspace/server'
import { getCookie } from 'hono/cookie'
import { createApp } from '../app.ts'
import { testCookie } from '../auth/routes.ts'
import { createSmtpMailer } from '../mail/mailer.ts'
import { serverWebSocket } from '../runtime-hosts/gateway.ts'
import { createFakeBillingProvider } from './fake-billing-provider.ts'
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
const billing = billingOf(process.env.SPYRIA_BILLING)
const fakeStripe = createFakeBillingProvider({ origin: `http://localhost:${port}/auth` })
const testDatabaseOf = (cookie: string | undefined) => (JSON.parse(cookie ?? '{}') as { db?: string }).db

const app = createApp({
  database: createDatabase(databaseUrlOf('postgres')),
  ...testAuthSettings,
  appOrigin: process.env.SPYRIA_APP_ORIGIN ?? 'http://localhost:5191',
  oidc: { ...testAuthSettings.oidc, redirectUri: `http://localhost:${port}/auth/callback` },
  authMode: 'sso',
  secretsKeyring: testSecretsKeyring,
  organizations: organizationsOf(process.env.SPYRIA_ORGANIZATIONS),
  billing,
  legalLinks: legalLinksOf({ terms: process.env.SPYRIA_TERMS_URL, privacy: process.env.SPYRIA_PRIVACY_URL }),
  ...(billing === 'stripe' && { billingProvider: fakeStripe.provider, billingEvents: fakeStripe.verifier }),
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
  .get('/auth/test/fake-stripe/checkout/:id', async (context) => {
    const checkout = fakeStripe.checkouts.find(({ id }) => id === context.req.param('id'))
    if (!checkout) return context.text('This checkout does not exist', 404)
    const subscriptionId = fakeStripe.completeCheckout(checkout.id)
    await fakeStripe.deliver(app, 'checkout.session.completed', subscriptionId, {
      databaseName: testDatabaseOf(getCookie(context, testCookie)),
    })
    return context.redirect(`${checkout.returnUrl}?checkout=done`)
  })
  .get('/auth/test/fake-stripe/portal', (context) =>
    context.html('<!doctype html><meta charset="utf-8"><title>Billing portal</title><h1>Billing portal</h1>'),
  )
  .post('/test/fake-stripe/fail-payment', async (context) => {
    const { subscriptionId, db } = await context.req.json<{ subscriptionId: string; db: string }>()
    if (!fakeStripe.subscriptions.has(subscriptionId)) return context.text('This subscription does not exist', 404)
    fakeStripe.failPayment(subscriptionId)
    await fakeStripe.deliver(app, 'invoice.payment_failed', subscriptionId, { databaseName: db })
    return context.body(null, 204)
  })

serveWithLifecycleLogs('sso_test_server', port, () =>
  Bun.serve({ port, hostname: '0.0.0.0', idleTimeout: 0, fetch: app.fetch, websocket: serverWebSocket }),
)
