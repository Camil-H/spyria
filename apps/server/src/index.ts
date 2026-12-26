import './secret-files.ts'
import { billingOf, billingRefusalOf, enterpriseUrlOf } from '@spyria/billing/server'
import { createDatabase } from '@spyria/db/postgres'
import { setModelDirectory } from '@spyria/db/server-writes'
import { deploymentOf, log } from '@spyria/kernel'
import { createLlmGateway } from '@spyria/profile/server'
import { hostUpdateCommandOf } from '@spyria/runtime/server'
import { createBifrostUsageLogs } from '@spyria/usage/server'
import { legalLinksOf, organizationsOf } from '@spyria/workspace/server'
import { createAgentBridge } from './agent-bridge/bridge.ts'
import { createApp, sessionClassifierOf } from './app.ts'
import { warnWhenFreeSignUpCannotWork } from './auth/free-sign-up.ts'
import { isSameSecret } from './auth/same-secret.ts'
import { createSecretBox, secretsKeyringFrom } from './auth/secret-box.ts'
import { enqueueSweeps } from './auth/sessions.ts'
import { assertInstanceAppsConfigured, assertOrganizationsServed, hasNoWorkspace } from './auth/sso.ts'
import { billingAdaptersOf } from './billing-settings.ts'
import { createGitHubCheckouts, createRepositoryAccess } from './github/github.ts'
import { createGitHubApi, githubDotCom } from './github/github-api.ts'
import { startJobWorker } from './job-worker.ts'
import { createModelCallRelay } from './llm-relay.ts'
import { createdHostSettingsOf } from './machines/created-host-settings.ts'
import { createSmtpMailer } from './mail/mailer.ts'
import { productionProblemsOf } from './production.ts'
import { publicOnlyFetch } from './public-fetch.ts'
import { createRateLimiter, rateBudgets, trustedProxyOf } from './rate-limits.ts'
import { createRuntimeHostGateway, serverWebSocket } from './runtime-hosts/gateway.ts'
import { readSpyriaAgentImage } from './spyria-agent-image.ts'
import { startTelemetry } from './telemetry.ts'
import { createCloudUpgrader, type UpgradeJob } from './upgrades/cloud-upgrader.ts'
import { createComposeUpgrader } from './upgrades/compose-upgrader.ts'
import { createReleaseCheck } from './upgrades/release-check.ts'

const productionProblems = productionProblemsOf(process.env)
if (productionProblems.length > 0) {
  console.error(`Spyria cannot start in production:\n${productionProblems.map((problem) => `- ${problem}`).join('\n')}`)
  process.exit(1)
}

const requiredEnvironment = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}
const instanceSignInAppOf = (preset: 'google' | 'microsoft', clientIdName: string, clientSecretName: string) => {
  const clientId = process.env[clientIdName]
  if (!clientId) return {}
  return { [preset]: { clientId, clientSecret: requiredEnvironment(clientSecretName) } }
}

const mailerOf = (smtpUrl = process.env.SPYRIA_SMTP_URL?.trim()) =>
  smtpUrl ? createSmtpMailer({ smtpUrl, from: requiredEnvironment('SPYRIA_MAIL_FROM') }) : undefined

const telemetry = startTelemetry()
const shutdownMilliseconds = 25_000
const sweepSchedulingMilliseconds = 60_000
const authModes = ['dex', 'sso'] as const
const authMode = authModes.find((mode) => mode === (process.env.SPYRIA_AUTH_MODE ?? 'dex'))
if (!authMode) throw new Error('SPYRIA_AUTH_MODE must be dex or sso')
const deployment = deploymentOf(process.env.SPYRIA_DEPLOYMENT)
const database = createDatabase()
const appOrigin = requiredEnvironment('SPYRIA_APP_ORIGIN')
const gatewaySettings = {
  url: requiredEnvironment('SPYRIA_GATEWAY_URL'),
  adminUser: requiredEnvironment('SPYRIA_GATEWAY_ADMIN_USER'),
  adminPassword: requiredEnvironment('SPYRIA_GATEWAY_ADMIN_PASSWORD'),
  toolServerFetch: publicOnlyFetch,
  oauthBase: process.env.SPYRIA_GATEWAY_OAUTH_BASE || `${appOrigin}/gateway-oauth`,
}
const llmGateway = createLlmGateway(gatewaySettings)
const tokenSecret = requiredEnvironment('SPYRIA_TOKEN_SECRET')
const secretsKeyring = secretsKeyringFrom(process.env)
const secretBox = createSecretBox(secretsKeyring)
const spyriaAgentImage = await readSpyriaAgentImage()
const version = process.env.SPYRIA_VERSION || undefined
const images = process.env.SPYRIA_IMAGES || undefined
const hostImage = version && images ? `${images}/spyria-host:${version}` : undefined
const releaseCheck = process.env.SPYRIA_RELEASE_CHECK === 'off' ? undefined : createReleaseCheck()
const upgraderOf = (
  { SPYRIA_UPGRADE_JOB: job, SPYRIA_UPDATER_URL: url, SPYRIA_UPDATER_TOKEN: token } = process.env,
) => {
  if (job)
    return createCloudUpgrader(JSON.parse(job) as UpgradeJob, version ?? 'dev', {
      latestRelease: async () => (await releaseCheck?.()) ?? null,
    })
  return url && token ? createComposeUpgrader({ url, token }) : undefined
}
const upgrader = upgraderOf()
const installHostToken = process.env.SPYRIA_INSTALL_HOST_TOKEN || undefined
const createdHosts = createdHostSettingsOf(process.env, { deployment, hostImage, origin: appOrigin, tokenSecret })
const rateLimiter = createRateLimiter(rateBudgets)
const billing = billingOf(process.env.SPYRIA_BILLING)
const enterpriseUrl = enterpriseUrlOf(process.env.SPYRIA_ENTERPRISE_URL)
const legalLinks = legalLinksOf({ terms: process.env.SPYRIA_TERMS_URL, privacy: process.env.SPYRIA_PRIVACY_URL })
const runtimeHosts = createRuntimeHostGateway({
  spyriaAgentImage,
  billing,
  awaitsFirstWorkspace: async (claimCode) =>
    isSameSecret(installHostToken, claimCode) && (await hasNoWorkspace(database.$client)),
  secretsKeyring,
  hostUpdateCommandOf: hostUpdateCommandOf({ deployment, origin: appOrigin }),
  databases: () => [database],
  afterHello: (helloDatabase, host) => agentBridge.forDatabase(helloDatabase).resumeHost(host),
  relayModelCall: createModelCallRelay({ llmGateway, agentBridge: () => agentBridge, limit: rateLimiter }),
})
const github = {
  api: createGitHubApi(githubDotCom),
  secretBox,
}
const agentBridge = createAgentBridge({
  sandboxProvider: runtimeHosts.sandboxProvider,
  spyriaAgentImage,
  sessionClassifierOf: sessionClassifierOf(llmGateway),
  repositoryCheckoutsOf: (checkoutDatabase) => createGitHubCheckouts(checkoutDatabase, github),
  deployment,
  billing,
})
const accountOidcIssuer = authMode === 'sso' ? process.env.SPYRIA_OIDC_ISSUER : undefined
const instanceSignInApps = {
  ...instanceSignInAppOf('google', 'SPYRIA_GOOGLE_CLIENT_ID', 'SPYRIA_GOOGLE_CLIENT_SECRET'),
  ...instanceSignInAppOf('microsoft', 'SPYRIA_MICROSOFT_CLIENT_ID', 'SPYRIA_MICROSOFT_CLIENT_SECRET'),
  ...(accountOidcIssuer && {
    oidc: {
      issuer: accountOidcIssuer,
      clientId: requiredEnvironment('SPYRIA_OIDC_CLIENT_ID'),
      clientSecret: requiredEnvironment('SPYRIA_OIDC_CLIENT_SECRET'),
    },
  }),
}
await assertInstanceAppsConfigured(database, instanceSignInApps)
const organizations = organizationsOf(process.env.SPYRIA_ORGANIZATIONS)
await assertOrganizationsServed(database, organizations)
const billingRefusal = billingRefusalOf(billing, organizations === 'several')
if (billingRefusal) throw new Error(billingRefusal)
const { billingProvider, billingEvents } = await billingAdaptersOf(billing, process.env)
warnWhenFreeSignUpCannotWork({ billing, organizations, authMode, instanceApps: instanceSignInApps })
const app = createApp({
  database,
  tokenSecret,
  oidc: {
    issuer: authMode === 'dex' ? requiredEnvironment('SPYRIA_OIDC_ISSUER') : '',
    clientId: authMode === 'dex' ? requiredEnvironment('SPYRIA_OIDC_CLIENT_ID') : '',
    redirectUri: requiredEnvironment('SPYRIA_OIDC_REDIRECT_URI'),
  },
  authMode,
  secretsKeyring,
  instanceSignInApps,
  mailer: mailerOf(),
  github,
  appOrigin,
  deployment,
  webDist: process.env.SPYRIA_WEB_DIST || undefined,
  llmGateway,
  runtimeHosts,
  agentBridge,
  spyriaAgentImage,
  rateLimiter,
  trustedProxy: trustedProxyOf(process.env.SPYRIA_TRUSTED_PROXY),
  zeroUrl: process.env.SPYRIA_ZERO_URL || undefined,
  version,
  hostImage,
  releaseCheck,
  upgrader,
  setupToken: process.env.SPYRIA_SETUP_TOKEN || undefined,
  installHostToken,
  organizations,
  billing,
  enterpriseUrl,
  legalLinks,
  billingProvider,
  billingEvents,
  createdHosts,
})
setModelDirectory(llmGateway.listedModels)
void llmGateway.refreshListedModels()
const jobWorker = startJobWorker(database, {
  sandboxProvider: runtimeHosts.sandboxProvider,
  spyriaAgentImage,
  repositoryAccess: createRepositoryAccess(database, github),
  agentBridge,
  llmGateway,
  usageLogs: createBifrostUsageLogs(gatewaySettings),
  createdHosts,
  billingProvider,
  billing,
})
const enqueueMissingSweeps = () =>
  enqueueSweeps(database).catch((error) =>
    log.error({
      event: 'job.sweeps_enqueue_failed',
      body: 'The server could not schedule the workspace sweeps',
      error,
    }),
  )
await enqueueMissingSweeps()
const sweepScheduling = setInterval(enqueueMissingSweeps, sweepSchedulingMilliseconds)
await agentBridge.forDatabase(database).resumeActiveTurns()
const server = Bun.serve({
  port: Number(process.env.PORT ?? 3000),
  hostname: '0.0.0.0',
  fetch: app.fetch,
  websocket: serverWebSocket,
})

const shutDown = async () => {
  setTimeout(() => process.exit(1), shutdownMilliseconds).unref()
  void server.stop()
  clearInterval(sweepScheduling)
  await jobWorker.stop()
  await runtimeHosts.close()
  await server.stop(true)
  await database.$client.end({ timeout: 5 })
  await telemetry.shutdown()
  process.exit(0)
}
process.once('SIGTERM', shutDown)
process.once('SIGINT', shutDown)
