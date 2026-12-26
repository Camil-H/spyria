import { randomBytes } from 'node:crypto'
import { resolveTxt as dnsResolveTxt } from 'node:dns/promises'
import { getMutator, mustGetMutator, mustGetQuery } from '@rocicorp/zero'
import { handleMutateRequest, handleQueryRequest } from '@rocicorp/zero/server'
import { zeroDrizzle } from '@rocicorp/zero/server/adapters/drizzle'
import {
  type Billing,
  type BillingEventVerifier,
  type BillingProvider,
  billingCheckoutPath,
  billingEventFromRequest,
  billingFromRequest,
  billingPath,
  billingPortalFromRequest,
  billingPortalPath,
  billingRenewalSeatsPath,
  billingRuntimeLimitPath,
  billingSeatNoticePath,
  billingSeatPurchaseDismissalPath,
  billingSeatsPath,
  billingWebhookPath,
  checkoutFromRequest,
  runtimeLimitFromRequest,
  seatAdditionFromRequest,
  seatNoticeFromRequest,
  seatPurchaseDismissalFromRequest,
  seatsAtRenewalFromRequest,
} from '@spyria/billing/server'
import {
  type AgentChat,
  browserDownloadsPath,
  chatAttachmentPathOf,
  chatAttachmentsPathOf,
  chatFileDownloadsPath,
  chatGitHubToolsPathOf,
  chatGitPathOf,
  chatMediaPathOf,
  chatPullRequestCommitsPathOf,
  chatQuestionPathOf,
  chatRoutingPathOf,
  chatWorkspacePathOf,
  commandOutputPathOf,
  contentDispositionOf,
  conversationMutators,
  createGatewaySessionClassifier,
  getAttachment,
  getChatRouting,
  getCommandOutput,
  historyPath,
  historyPeriodFromRequest,
  isGitAction,
  isWorkspaceRead,
  mediaResponseOf,
  openBrowserDownload,
  questionAnswerOf,
  uploadAttachmentFromRequest,
} from '@spyria/conversation/server'
import type { Database } from '@spyria/db/postgres'
import { schema } from '@spyria/db/zero'
import { queries, type Transact, type ZeroContext } from '@spyria/db/zero-queries'
import {
  chatId,
  DomainError,
  defaultDeployment,
  integrationActor,
  log,
  MissingChatPermission,
  messageId,
  type RuntimeHostId,
  workspaceId as toWorkspaceId,
} from '@spyria/kernel'
import { onboardingMutators } from '@spyria/onboarding/server'
import {
  addLlmCredentialFromRequest,
  checkToolConnectionsFromRequest,
  type createLlmGateway,
  createMemberKeyReader,
  githubConnectionChannel,
  githubConnectionPath,
  llmCredentialsPath,
  profileMutators,
  signInCallbackScriptOf,
  toolConnectionFromRequest,
  toolConnectionsPath,
  toolConsentCallbackPath,
  toolConsentPageFromRequest,
  workspaceConnectionFromRequest,
  workspaceConnectionsPath,
} from '@spyria/profile/server'
import {
  addRuntimeHostFromRequest,
  type CreatedHostSettings,
  createdHostHoursFromRequest,
  createdHostsPath,
  createHostFromRequest,
  hostScriptOf,
  hostScriptPath,
  hostUpdateCommandOf,
  renewClaimCodeFromRequest,
  runtimeHostsPath,
  runtimeMutators,
  updateRuntimeHostFromRequest,
} from '@spyria/runtime/server'
import {
  auditCsvFromRequest,
  auditCsvPath,
  auditLogPath,
  auditPageFromRequest,
  auditRetentionFromRequest,
  auditRetentionPath,
  budgetsFromRequest,
  budgetsPath,
  createBudgetGuard,
  ownBudgetFromRequest,
  ownBudgetPath,
  ownSpendFromRequest,
  ownSpendPath,
  ownSpendTrendFromRequest,
  ownSpendTrendPath,
  spendPath,
  spendTrendPath,
  workspaceSpendFromRequest,
  workspaceSpendTrendFromRequest,
} from '@spyria/usage/server'
import {
  accountProvidersOf,
  createDevChatFromRequest,
  devChatsPath,
  domainClaimReleasePath,
  domainClaimsPath,
  domainClaimVerificationPath,
  type GitHubSettingsInput,
  githubAppCreatedPath,
  githubAppManifestPath,
  githubBranchesPath,
  githubCallbackPath,
  githubConfiguredPath,
  githubRepositoriesPath,
  githubSettingsPath,
  githubWebhooksPath,
  type InstanceApps,
  type LegalLinks,
  type Organizations,
  spyriaUpgradePath,
  spyriaVersionPath,
  ssoAddressesPath,
  ssoPresetPath,
  ssoSettingsPath,
  ssoStopPath,
  workspaceMutators,
} from '@spyria/workspace/server'
import { type Context, Hono, type Next } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { compress } from 'hono/compress'
import { HTTPException } from 'hono/http-exception'
import { routePath } from 'hono/route'
import { type AgentBridge, createAgentBridge } from './agent-bridge/bridge.ts'
import {
  claimDomain,
  listDomainClaims,
  type ResolveTxt,
  releaseDomainClaim,
  verifyDomainClaim,
} from './auth/domain-claims.ts'
import { createOidc, type OidcSettings, type ProviderFetch } from './auth/oidc.ts'
import { type AuthMode, createAuthRoutes, sessionIdInCookieOf } from './auth/routes.ts'
import { isSameSecret } from './auth/same-secret.ts'
import { createSecretBox, type SecretsKeyring, secretsKeyringOf } from './auth/secret-box.ts'
import { sessionEndingsOf } from './auth/session-endings.ts'
import { createSessionAuthenticator, errorByStatus } from './auth/session-tokens.ts'
import { findLiveSessions, findMemberIn } from './auth/sessions.ts'
import { addressesToCheck, hasNoWorkspace, readSsoSettings, signInPresetOf, stopWorkspaceSso } from './auth/sso.ts'
import {
  disconnectGitHub,
  finishGitHubAppCreation,
  finishGitHubConnection,
  type GitHubDependencies,
  githubConnectionOf,
  isGitHubConfigured,
  memberRepositories,
  readGitHubSettings,
  receiveGitHubWebhook,
  repositoryBranches,
  saveGitHubSettings,
  startGitHubAppCreation,
  startGitHubConnection,
} from './github/github.ts'
import { createGitHubApi, githubDotCom } from './github/github-api.ts'
import { createModelCallRelay } from './llm-relay.ts'
import type { Mailer } from './mail/mailer.ts'
import { createOperatorRoutes } from './operator/operator-routes.ts'
import {
  createFreeWorkspaceLimit,
  createRateLimiter,
  limitOfMutation,
  type RateBudgets,
  type RateLimiter,
  rateBudgets,
  rateLimitedBy,
  requestAddressOf,
  type TrustedProxy,
} from './rate-limits.ts'
import { pageNonceOf, securedResponses } from './response-security.ts'
import { createRuntimeHostGateway, type RuntimeHostGateway } from './runtime-hosts/gateway.ts'
import { securityTxtOf, securityTxtPath } from './security-txt.ts'
import { contextOf, withSpan } from './telemetry.ts'
import { bindConsentToBrowser, takeConsentOfThisBrowser } from './tool-consent-browser.ts'
import { toolListChangesOf } from './tool-list-changes.ts'
import type { ReleaseCheck } from './upgrades/release-check.ts'
import type { Upgrader } from './upgrades/upgrader.ts'
import { spyriaVersionOf, upgradeSpyria } from './upgrades/upgrades.ts'
import { webAppResponse } from './web-app.ts'
import { createZeroForwarding, isWebSocketUpgrade, type WatchZeroSession, zeroPathPrefix } from './zero-forwarding.ts'

const healthCheckMilliseconds = 2000
const isPassingHealthCheck = (route: string, status: number) =>
  (route === '/health' || route.startsWith('/health/')) && status < 400
const passesWithinTimeout = (check: () => Promise<boolean>) =>
  Promise.race([check().catch(() => false), Bun.sleep(healthCheckMilliseconds).then(() => false)])
const questionIdPattern = /^[\w-]{1,64}$/
const readRevokingMutations = new Set([
  'conversation.removeMember',
  'conversation.leaveChat',
  'workspace.changeVisibility',
])
type LlmGateway = ReturnType<typeof createLlmGateway>
type ApiEnvironment = {
  Variables: { zeroContext: ZeroContext; transact: Transact; database: Database; databaseName?: string }
}
type ApiContext = Context<ApiEnvironment>

export const sessionClassifierOf =
  (
    llmGateway: LlmGateway,
    {
      gatewayUrlOf = () => llmGateway.url,
      headersOf,
      timeoutMilliseconds,
    }: {
      gatewayUrlOf?: (database: Database) => string
      headersOf?: (database: Database, chat: AgentChat) => Record<string, string>
      timeoutMilliseconds?: number
    } = {},
  ) =>
  (database: Database) => {
    const transact: Transact = (work) => zeroDrizzle(schema, database).transaction(work)
    const usedUpBudgetOf = createBudgetGuard(transact)
    return createGatewaySessionClassifier({
      gatewayUrl: () => gatewayUrlOf(database),
      virtualKeyOf: createMemberKeyReader(transact, llmGateway),
      usedUpBudgetPeriodOf: usedUpBudgetOf,
      listedModels: llmGateway.listedModels,
      readsImages: llmGateway.readsImages,
      headersOf: headersOf && ((chat) => headersOf(database, chat)),
      timeoutMilliseconds,
    })
  }

const browserDownloadFormBytes = 16 * 1024
const requestBodyBytes = 1024 * 1024
const zeroRequestBodyBytes = 16 * 1024 * 1024
const githubWebhookBodyBytes = 25 * 1024 * 1024
const attachmentUploadPath = new RegExp(`^${chatAttachmentsPathOf('[^/]+')}$`)
const bodyLimitOf = (maxSize: number) => bodyLimit({ maxSize, onError: (context) => context.text('Refused', 413) })
const defaultBodyLimit = bodyLimitOf(requestBodyBytes)
const bodyLimitByPath = new Map([
  ['/api/query', bodyLimitOf(zeroRequestBodyBytes)],
  ['/api/mutate', bodyLimitOf(zeroRequestBodyBytes)],
  [githubWebhooksPath, bodyLimitOf(githubWebhookBodyBytes)],
])
const limitedBody = (context: Context, next: Next) =>
  attachmentUploadPath.test(context.req.path)
    ? next()
    : (bodyLimitByPath.get(context.req.path) ?? defaultBodyLimit)(context, next)

const statusByErrorCode: Record<string, number> = {
  missing_workspace_permission: 403,
  webhook_signature_not_valid: 401,
  billing_not_on: 409,
  history_period_set_by_plan: 409,
  checkout_not_offered: 409,
  subscription_already_live: 409,
  no_subscription: 409,
  no_billing_account: 409,
  billing_provider_failed: 502,
  offers_missing: 502,
  runtime_prices_missing: 502,
  runtime_limit_not_valid: 400,
  runtime_hours_used_up: 403,
  trial_runtime_hours_used_up: 403,
  unpaid_runtime_hours_used_up: 403,
  missing_chat_permission: 403,
  repository_not_allowed: 403,
  github_refused: 422,
  connection_sign_in_refused: 422,
  connection_sign_in_failed: 422,
  oauth_client_required: 422,
  github_unreachable: 502,
  local_sessions_off: 403,
  member_limit_reached: 403,
  external_guests_not_on_plan: 403,
  custom_roles_not_on_plan: 403,
  tool_server_limit_reached: 403,
  runtime_hosts_not_on_plan: 403,
  audit_export_not_on_plan: 403,
  audit_retention_not_on_plan: 403,
  host_not_found: 404,
  not_workspace_admin: 403,
  upgrade_refused: 409,
  upgrades_unavailable: 409,
  upgrader_unreachable: 502,
  cloud_unanswered: 504,
  cloud_unavailable: 502,
  attachment_not_allowed: 415,
  attachment_too_large: 413,
  too_many_pending_uploads: 413,
  attachment_storage_full: 413,
  attachment_not_found: 404,
  pull_request_not_in_chat: 404,
  runtime_media_unavailable: 404,
  replaced_path_not_valid: 400,
  workspace_file_unavailable: 404,
  workspace_download_too_large: 413,
  workspace_file_changed: 409,
  workspace_downloads_busy: 429,
  web_page_unreachable: 502,
  web_page_not_public: 403,
  web_page_too_large: 413,
}

const endpointResponse = async (request: string, successStatus: number, endpoint: () => Promise<unknown>) => {
  try {
    const result = await endpoint()
    if (result instanceof Response) return result
    return result ? Response.json(result, { status: successStatus }) : new Response(null, { status: successStatus })
  } catch (error) {
    if (error instanceof DomainError) {
      const { code, ...fields } = error.details
      return Response.json(
        { error: code, message: error.message, ...fields },
        { status: statusByErrorCode[code] ?? 400 },
      )
    }
    log.error({ event: 'http.request.failed', body: `${request} failed`, error })
    return Response.json({ error: 'internal' }, { status: 500 })
  }
}

export const createApp = ({
  database,
  tokenSecret,
  oidc,
  authMode = 'dex',
  secretsKeyring,
  microsoftLoginOrigin,
  instanceSignInApps,
  mailer,
  appOrigin,
  deployment = defaultDeployment,
  webDist,
  testDatabaseByName,
  llmGateway,
  hostImage,
  releaseCheck,
  upgrader,
  offersUpgrades = false,
  version = 'dev',
  setupToken,
  installHostToken,
  organizations = 'several',
  billing = 'off',
  enterpriseUrl,
  legalLinks,
  billingProvider,
  billingEvents,
  createdHosts,
  rateLimits = rateBudgets,
  rateLimiter: limit = createRateLimiter(rateLimits),
  runtimeHosts = createRuntimeHostGateway({
    awaitsFirstWorkspace: async (claimCode) =>
      isSameSecret(installHostToken, claimCode) && (await hasNoWorkspace(database.$client)),
    databases: () => [database],
    secretsKeyring: secretsKeyring ?? secretsKeyringOf(randomBytes(32).toString('hex')),
    relayModelCall: llmGateway && createModelCallRelay({ llmGateway, agentBridge: () => agentBridge, limit }),
    hostUpdateCommandOf: hostUpdateCommandOf({ deployment, origin: appOrigin }),
    billing,
  }),
  agentBridge = createAgentBridge({ sandboxProvider: runtimeHosts.sandboxProvider, deployment }),
  spyriaAgentImage,
  github,
  resolveTxt = dnsResolveTxt,
  trustedProxy,
  zeroUrl,
  issuerFetch,
}: {
  database: Database
  tokenSecret: string
  oidc: OidcSettings
  authMode?: AuthMode
  secretsKeyring?: SecretsKeyring
  microsoftLoginOrigin?: string
  instanceSignInApps?: InstanceApps
  mailer?: Mailer
  appOrigin: string
  deployment?: string
  webDist?: string
  testDatabaseByName?: (databaseName: string) => Database
  llmGateway?: LlmGateway
  runtimeHosts?: RuntimeHostGateway
  agentBridge?: AgentBridge
  spyriaAgentImage?: string
  github?: GitHubDependencies
  resolveTxt?: ResolveTxt
  rateLimits?: RateBudgets
  rateLimiter?: RateLimiter
  trustedProxy?: TrustedProxy
  zeroUrl?: string
  hostImage?: string
  releaseCheck?: ReleaseCheck
  upgrader?: Upgrader
  offersUpgrades?: boolean
  version?: string
  setupToken?: string
  installHostToken?: string
  organizations?: Organizations
  billing?: Billing
  enterpriseUrl?: string
  legalLinks?: LegalLinks
  billingProvider?: BillingProvider
  billingEvents?: BillingEventVerifier
  createdHosts?: CreatedHostSettings
  issuerFetch?: ProviderFetch
}) => {
  const rateLimited = rateLimitedBy(limit, trustedProxy)
  const mutatorNamed = (name: string) =>
    getMutator(workspaceMutators, name) ??
    getMutator(profileMutators, name) ??
    getMutator(runtimeMutators, name) ??
    getMutator(onboardingMutators, name) ??
    mustGetMutator(conversationMutators, name)
  const databaseOf = (databaseName: string | undefined) =>
    databaseName === undefined ? database : testDatabaseByName?.(databaseName)
  const authenticate = createSessionAuthenticator(tokenSecret, findMemberIn(databaseOf))
  const watchZeroSession: WatchZeroSession = async (authToken, end) => {
    const authentication = await authenticate(`Bearer ${authToken}`).catch(() => undefined)
    const sessionDatabase = authentication?.status === 200 ? databaseOf(authentication.databaseName) : undefined
    return authentication?.status === 200 && sessionDatabase
      ? sessionEndingsOf(sessionDatabase).watch({
          workspaceId: authentication.context.workspaceId,
          sessionId: authentication.sessionId,
          end,
        })
      : undefined
  }
  const sso = {
    secretBox: secretsKeyring && createSecretBox(secretsKeyring),
    microsoftLoginOrigin,
    instanceApps: instanceSignInApps,
    installHostToken,
    organizations,
    billing,
    enterpriseUrl,
    legalLinks,
    requiresHttpsIssuers: new URL(appOrigin).protocol === 'https:',
    issuerFetch,
  }
  const githubDependencies = github ?? { api: createGitHubApi(githubDotCom), secretBox: sso.secretBox }
  const billingSettings = {
    billing,
    provider: billingProvider,
    verifier: billingEvents,
    returnUrlOf: (workspace: string) => `${appOrigin}/w/${encodeURIComponent(workspace)}/settings/billing`,
  }
  const githubCallbackUrl = `${appOrigin}${githubCallbackPath}`
  const githubConnectionPage = (isConnected: boolean, state: string, scriptNonce: string) =>
    `<!doctype html><meta charset="utf-8"><title>GitHub</title><p>${isConnected ? 'GitHub is connected. You can close this window.' : 'GitHub could not be connected. Close this window and try again.'}</p>${signInCallbackScriptOf(githubConnectionChannel, { state, connected: isConnected }, scriptNonce)}`
  const hasAccountSignIn = authMode === 'dex' || accountProvidersOf(instanceSignInApps ?? {}).length > 0
  const externalGuestsCanSignIn = hasAccountSignIn || mailer !== undefined
  const gatewayOf = () => {
    if (!llmGateway) throw new Error('No LLM gateway is configured')
    return llmGateway
  }
  const workspaceConnectionResponse = async (context: ApiContext, action: string, connectionId: string) => {
    const body = await context.req.json().catch(() => null)
    const response = await endpointResponse(
      'A workspace connection request',
      action === 'add' ? 201 : 200,
      async () => {
        const zeroContext = context.get('zeroContext')
        const result = await workspaceConnectionFromRequest(
          context.get('transact'),
          zeroContext,
          gatewayOf(),
          action,
          connectionId,
          body,
        )
        toolListChangesOf(context.get('database')).announceToolListChange(zeroContext.workspaceId)
        return result
      },
    )
    return bindConsentToBrowser(response, appOrigin)
  }
  const app = new Hono<ApiEnvironment>()
    .use((context, next) => {
      const startedAt = performance.now()
      const method = context.req.method
      const incoming = { traceparent: context.req.header('traceparent'), tracestate: context.req.header('tracestate') }
      return withSpan(
        method,
        { 'http.request.method': method, 'url.path': context.req.path },
        async (span) => {
          await next()
          const route = routePath(context, -1)
          const status = context.res.status
          span.updateName(`${method} ${route}`)
          span.setAttributes({ 'http.route': route, 'http.response.status_code': status })
          if (isPassingHealthCheck(route, status)) return
          log.info({
            event: 'http.request',
            body: 'Request handled',
            attributes: {
              'http.request.method': method,
              'url.path': context.req.path,
              'http.route': route,
              'http.response.status_code': status,
              duration_ms: Math.round(performance.now() - startedAt),
              'workspace.id': context.get('zeroContext')?.workspaceId,
            },
          })
        },
        contextOf(incoming),
      )
    })
    .use(securedResponses(appOrigin))
    .use(limitedBody)
    .onError((error, context) => {
      if (error instanceof MissingChatPermission)
        return context.json({ error: error.code, message: error.message }, 403)
      if (error instanceof HTTPException) return error.getResponse()
      log.error({ event: 'http.request.failed', body: 'A request failed', error })
      return context.text('Internal Server Error', 500)
    })
    .notFound(
      async (context) =>
        (webDist && (await webAppResponse(webDist, context.req.raw))) || context.text('404 Not Found', 404),
    )
    .get(securityTxtPath, (context) =>
      context.text(securityTxtOf(new Date()), 200, { 'content-type': 'text/plain; charset=utf-8' }),
    )
    .get('/health/live', async (context) =>
      (await passesWithinTimeout(() => database.$client`select 1`.then(() => true)))
        ? context.json({ status: 'ok' })
        : context.json({ status: 'degraded', failing: ['database'] }, 503),
    )
    .get('/health', async (context) => {
      const checks = Object.entries({
        database: () => database.$client`select 1`.then(() => true),
        ...(llmGateway && {
          gateway: () =>
            fetch(`${llmGateway.url}/health`, { signal: AbortSignal.timeout(healthCheckMilliseconds) }).then(
              (response) => response.ok,
            ),
        }),
        ...(zeroUrl && {
          zero: () =>
            fetch(new URL('/keepalive', zeroUrl), { signal: AbortSignal.timeout(healthCheckMilliseconds) }).then(
              (response) => response.ok,
            ),
        }),
      })
      const passed = await Promise.all(checks.map(([, check]) => passesWithinTimeout(check)))
      const failing = checks.flatMap(([name], index) => (passed[index] ? [] : [name]))
      return failing.length === 0 ? context.json({ status: 'ok' }) : context.json({ status: 'degraded', failing }, 503)
    })
    .all(
      `${zeroPathPrefix}/*`,
      (context, next) => (isWebSocketUpgrade(context) ? rateLimited('zeroConnections')(context, next) : next()),
      zeroUrl ? createZeroForwarding(zeroUrl, watchZeroSession) : (context) => context.notFound(),
    )
    .get('/host', rateLimited('hostConnection'), runtimeHosts.upgrade)
    .get(hostScriptPath, (context) =>
      context.body(hostScriptOf({ deployment, origin: appOrigin, image: hostImage }), 200, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      }),
    )
    .get('/api/stream', agentBridge.stream(authenticate, databaseOf))
    .get('/api/browser', agentBridge.browserStream(authenticate, databaseOf))
    .post(
      browserDownloadsPath,
      rateLimited('browserDownloads'),
      bodyLimitOf(browserDownloadFormBytes),
      async (context) => {
        const form = await context.req.parseBody().catch(() => ({}) as Record<string, unknown>)
        const authentication =
          typeof form.session === 'string'
            ? await authenticate(`Bearer ${form.session}`).catch(() => undefined)
            : undefined
        const download =
          authentication?.status === 200 && typeof form.token === 'string'
            ? openBrowserDownload(form.token, authentication.context)
            : undefined
        if (!download) return context.text('This download is no longer available', 404)
        return new Response(download.body, {
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(download.size),
            'content-disposition': contentDispositionOf(download.name),
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        })
      },
    )
    .post(
      chatFileDownloadsPath,
      rateLimited('workspaceDownloads'),
      bodyLimitOf(browserDownloadFormBytes),
      async (context) => {
        const form = await context.req.parseBody().catch(() => ({}) as Record<string, unknown>)
        const authentication =
          typeof form.session === 'string'
            ? await authenticate(`Bearer ${form.session}`).catch(() => undefined)
            : undefined
        const sessionDatabase = authentication?.status === 200 ? databaseOf(authentication.databaseName) : undefined
        if (authentication?.status !== 200 || !sessionDatabase || typeof form.chatId !== 'string')
          return context.text('Sign in again to download this file', 401)
        const { workspaceId, userId } = authentication.context
        try {
          const download = await agentBridge
            .forDatabase(sessionDatabase)
            .downloadWorkspaceFiles(
              { workspaceId, chatId: chatId(form.chatId) },
              userId,
              typeof form.path === 'string' ? form.path : '',
            )
          return new Response(download.body, {
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(download.size),
              'content-disposition': contentDispositionOf(download.name),
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          })
        } catch (error) {
          if (!(error instanceof DomainError)) throw error
          return new Response(error.message, {
            status: statusByErrorCode[error.details.code] ?? 400,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          })
        }
      },
    )
    .get(toolConsentCallbackPath, async (context) =>
      context.html(
        await toolConsentPageFromRequest(
          gatewayOf(),
          new URL(context.req.url).search,
          takeConsentOfThisBrowser(context),
          pageNonceOf(context),
        ),
      ),
    )
    .get(githubCallbackPath, async (context) => {
      const { code = '', state = '' } = context.req.query()
      const isConnected = await finishGitHubConnection(databaseOf, githubDependencies, tokenSecret, {
        code,
        state,
        isSignedInHereAs: async (database, { workspaceId, userId }) => {
          const sessionId = sessionIdInCookieOf(context, appOrigin, workspaceId)
          if (!sessionId) return false
          const sessions = await findLiveSessions(database, [[workspaceId, sessionId]])
          return sessions.some((session) => session.userId === userId)
        },
      }).catch(() => false)
      return context.html(githubConnectionPage(isConnected, state, pageNonceOf(context)), isConnected ? 200 : 400)
    })
    .get(githubAppCreatedPath, async (context) => {
      const { code = '', state = '' } = context.req.query()
      const installationUrl = await finishGitHubAppCreation(databaseOf, githubDependencies, tokenSecret, {
        code,
        state,
      }).catch((error: unknown) =>
        error instanceof DomainError ? error : new Error('The GitHub App could not be created: try again from Spyria'),
      )
      if (typeof installationUrl === 'string') return context.redirect(installationUrl)
      return context.html(
        `<!doctype html><meta charset="utf-8"><title>GitHub App</title><p>${installationUrl.message.replaceAll('<', '&lt;')}</p>`,
        400,
      )
    })
    .post(githubWebhooksPath, rateLimited('githubWebhooks'), async (context) => {
      const testDatabaseName = testDatabaseByName && context.req.query('db')
      const webhookDatabase = (testDatabaseName && databaseOf(testDatabaseName)) || database
      const outcome = await receiveGitHubWebhook(
        webhookDatabase,
        githubDependencies,
        {
          appId: context.req.header('x-github-hook-installation-target-id'),
          event: context.req.header('x-github-event'),
          deliveryId: context.req.header('x-github-delivery'),
          signature: context.req.header('x-hub-signature-256'),
          body: await context.req.text(),
        },
        (card, event) =>
          agentBridge.forDatabase(webhookDatabase).applyPullRequestEvent(toWorkspaceId(card.workspaceId), {
            actor: integrationActor('github'),
            cardId: messageId(card.id),
            ...event,
          }),
      )
      return context.json({ outcome }, outcome === 'refused' ? 401 : outcome === 'ignored' ? 202 : 200)
    })
    .post(billingWebhookPath, rateLimited('billingWebhooks'), async (context) => {
      const testDatabaseName = testDatabaseByName && context.req.query('db')
      const webhookDatabase = (testDatabaseName && databaseOf(testDatabaseName)) || database
      const webhookZero = zeroDrizzle(schema, webhookDatabase)
      return endpointResponse('A billing event', 200, async () => {
        const received = await billingEventFromRequest((work) => webhookZero.transaction(work), billingSettings, {
          body: await context.req.text(),
          signature: context.req.header('stripe-signature'),
        })
        if (received.outcome === 'unknown_workspace')
          log.warn({
            event: 'billing.event_unknown_workspace',
            body: 'A billing event names no workspace of this instance',
            attributes: { 'billing.event.id': received.event.id, 'billing.event.type': received.event.type },
          })
        return { outcome: received.outcome }
      })
    })
    .route(
      '/auth',
      createAuthRoutes({
        oidc: createOidc(oidc),
        redirectUri: oidc.redirectUri,
        authMode,
        sso,
        tokenSecret,
        appOrigin,
        deployment,
        version,
        hostImage,
        createdHostLimit: createdHosts?.machineCloud ? createdHosts.createdHostLimit : 0,
        setupToken,
        database,
        authenticate,
        testDatabaseByName,
        rateLimited,
        limitFreeWorkspace: createFreeWorkspaceLimit(limit, rateLimits),
        requestAddressOf: (context) => requestAddressOf(context, trustedProxy),
        mailer,
      }),
    )
    .route('/operator', createOperatorRoutes({ tokenSecret, database, rateLimited }))
    .use('/api/*', async (context, next) => {
      const authentication = await authenticate(context.req.header('authorization'))
      if (authentication.status !== 200)
        return context.json({ error: errorByStatus[authentication.status] }, authentication.status)
      const requestDatabase = databaseOf(authentication.databaseName) ?? database
      context.set('zeroContext', { ...authentication.context, billing })
      context.set('database', requestDatabase)
      context.set('databaseName', authentication.databaseName)
      const zeroDatabase = zeroDrizzle(schema, requestDatabase)
      context.set('transact', (work) => zeroDatabase.transaction(work))
      await next()
    })
    .post('/api/query', async (context) => {
      const ctx = context.get('zeroContext')
      return context.json(
        await handleQueryRequest({
          handler: (name, args) => mustGetQuery(queries, name).fn({ args, ctx }),
          schema,
          request: context.req.raw,
          userID: ctx.userId,
        }),
      )
    })
    .post('/api/mutate', async (context) => {
      const ctx = context.get('zeroContext')
      return context.json(
        await handleMutateRequest({
          dbProvider: zeroDrizzle(schema, context.get('database')),
          handler: async (transact, mutation) => {
            const response = await transact((tx, name, args) =>
              withSpan(`mutate ${name}`, { 'mutation.name': name, 'workspace.id': ctx.workspaceId }, () => {
                const limitName = limitOfMutation(name, args)
                const requester = { ...ctx, databaseName: context.get('databaseName') }
                if (limitName) limit(limitName, requester)
                const limitMessage = (isPrompt: boolean) => limit(isPrompt ? 'prompts' : 'messages', requester)
                return mutatorNamed(name).fn({
                  args,
                  tx,
                  ctx: { ...ctx, spyriaAgentImage, limitMessage, externalGuestsCanSignIn },
                })
              }),
            )
            if ('error' in response.result) return response
            if (mutation.name === 'runtime.removeHost')
              runtimeHosts.disconnect(ctx.workspaceId, (mutation.args[0] as { hostId: RuntimeHostId }).hostId)
            if (mutation.name === 'workspace.removeMember') {
              const { memberId } = mutation.args[0] as { memberId: string }
              for (const { id } of await context.get('database').$client<{ id: RuntimeHostId }[]>`
                select id from runtime_hosts where workspace_id = ${ctx.workspaceId} and owner_id = ${memberId}`)
                runtimeHosts.disconnect(ctx.workspaceId, id)
            }
            if (mutation.name === 'conversation.switchChatToolServer')
              toolListChangesOf(context.get('database')).announceChatToolListChange(
                ctx.workspaceId,
                chatId((mutation.args[0] as { chatId: string }).chatId),
              )
            if (readRevokingMutations.has(mutation.name))
              await agentBridge.forDatabase(context.get('database')).revokeUnreadable({
                workspaceId: ctx.workspaceId,
                chatId: chatId((mutation.args[0] as { chatId: string }).chatId),
              })
            return response
          },
          request: context.req.raw,
          userID: ctx.userId,
        }),
      )
    })
    .get(commandOutputPathOf(':chatId', ':stepId'), async (context) => {
      const [chatId = '', stepId = ''] = [context.req.param('chatId'), context.req.param('stepId')]
      return context.text(
        await context.get('transact')((tx) => getCommandOutput(tx, context.get('zeroContext'), chatId, stepId)),
      )
    })
    .get(chatRoutingPathOf(':chatId'), async (context) =>
      context.json(
        await getChatRouting(context.get('transact'), context.get('zeroContext'), context.req.param('chatId') ?? ''),
      ),
    )
    .post(chatQuestionPathOf(':chatId', ':questionId'), async (context) => {
      const answer = questionAnswerOf(await context.req.json().catch(() => null))
      if (!answer) return context.json({ error: 'invalid_answer' }, 400)
      const questionId = context.req.param('questionId') ?? ''
      if (!questionIdPattern.test(questionId)) return context.json({ error: 'invalid_question' }, 400)
      const { workspaceId, userId } = context.get('zeroContext')
      const status = await agentBridge
        .forDatabase(context.get('database'))
        .answerQuestion({ workspaceId, chatId: chatId(context.req.param('chatId') ?? '') }, userId, questionId, answer)
      return new Response(null, { status })
    })
    .get(chatWorkspacePathOf(':chatId', ':read'), compress(), async (context) => {
      const read = context.req.param('read') ?? ''
      if (!isWorkspaceRead(read)) return context.json({ error: 'invalid_read' }, 400)
      const { workspaceId, userId } = context.get('zeroContext')
      return endpointResponse('Reading a chat workspace', 200, () =>
        agentBridge
          .forDatabase(context.get('database'))
          .readWorkspace(
            { workspaceId, chatId: chatId(context.req.param('chatId') ?? '') },
            userId,
            read,
            context.req.query('path') ?? '',
          ),
      )
    })
    .get(chatPullRequestCommitsPathOf(':chatId', ':number'), compress(), async (context) => {
      const number = Number(context.req.param('number'))
      if (!Number.isSafeInteger(number) || number < 1) return context.json({ error: 'invalid_pull_request' }, 400)
      const { workspaceId, userId } = context.get('zeroContext')
      return endpointResponse('Reading the commits of a pull request', 200, () =>
        agentBridge
          .forDatabase(context.get('database'))
          .readPullRequestCommits({ workspaceId, chatId: chatId(context.req.param('chatId') ?? '') }, userId, number),
      )
    })
    .post(chatAttachmentsPathOf(':chatId'), rateLimited('uploads'), (context) =>
      endpointResponse('Uploading an attachment', 201, async () =>
        uploadAttachmentFromRequest(context.get('transact'), context.get('zeroContext'), {
          chatId: context.req.param('chatId') ?? '',
          name: context.req.query('name') ?? '',
          request: context.req.raw,
        }),
      ),
    )
    .get(chatAttachmentPathOf(':chatId', ':attachmentId'), rateLimited('attachmentReads'), (context) =>
      endpointResponse('Reading an attachment', 200, async () =>
        mediaResponseOf({
          ...(await context.get('transact')((tx) =>
            getAttachment(
              tx,
              context.get('zeroContext'),
              context.req.param('chatId') ?? '',
              context.req.param('attachmentId') ?? '',
            ),
          )),
          isImmutable: true,
        }),
      ),
    )
    .get(chatMediaPathOf(':chatId'), rateLimited('runtimeMediaReads'), (context) => {
      const { workspaceId, userId } = context.get('zeroContext')
      const path = context.req.query('path') ?? ''
      return endpointResponse('Reading a runtime file', 200, async () =>
        mediaResponseOf({
          ...(await agentBridge
            .forDatabase(context.get('database'))
            .readRuntimeMedia({ workspaceId, chatId: chatId(context.req.param('chatId') ?? '') }, userId, path)),
          name: path.split('/').at(-1) ?? 'file',
          isImmutable: false,
        }),
      )
    })
    .get(chatGitHubToolsPathOf(':chatId'), async (context) => {
      const { workspaceId, userId } = context.get('zeroContext')
      const tools = await agentBridge
        .forDatabase(context.get('database'))
        .githubToolsInChat({ workspaceId, chatId: chatId(context.req.param('chatId') ?? '') }, userId)
      return context.json({ tools })
    })
    .post(chatGitPathOf(':chatId', ':action'), async (context) => {
      const action = context.req.param('action') ?? ''
      if (!isGitAction(action)) return context.json({ error: 'invalid_action' }, 400)
      const { workspaceId, userId } = context.get('zeroContext')
      const outcome = await agentBridge.forDatabase(context.get('database')).runGitAction({
        chat: { workspaceId, chatId: chatId(context.req.param('chatId') ?? '') },
        memberId: userId,
        action,
      })
      return context.json(outcome, outcome.isRefused ? 403 : 200)
    })
    .post(chatWorkspacePathOf(':chatId', 'wake'), (context) => {
      const { workspaceId, userId } = context.get('zeroContext')
      return endpointResponse('Waking a chat workspace', 204, () =>
        agentBridge
          .forDatabase(context.get('database'))
          .wakeWorkspace({ workspaceId, chatId: chatId(context.req.param('chatId') ?? '') }, userId),
      )
    })
    .post(llmCredentialsPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Adding an LLM credential', 201, async () => {
        await addLlmCredentialFromRequest(context.get('transact'), context.get('zeroContext'), body, gatewayOf())
      })
    })
    .get(auditLogPath, (context) =>
      endpointResponse('Reading the audit log', 200, () =>
        auditPageFromRequest(context.get('transact'), context.get('zeroContext'), context.req.query()),
      ),
    )
    .get(auditCsvPath, (context) =>
      endpointResponse('Exporting the audit log', 200, async () => {
        const csv = await auditCsvFromRequest(context.get('transact'), context.get('zeroContext'), context.req.query())
        return new Response(csv.pipeThrough(new TextEncoderStream()), {
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="audit-log.csv"',
          },
        })
      }),
    )
    .get(spendPath, (context) =>
      endpointResponse('Reading the workspace spend', 200, () =>
        workspaceSpendFromRequest(context.get('transact'), context.get('zeroContext'), context.req.query()),
      ),
    )
    .get(ownSpendPath, (context) =>
      endpointResponse('Reading own usage', 200, () =>
        ownSpendFromRequest(context.get('transact'), context.get('zeroContext'), context.req.query()),
      ),
    )
    .get(spendTrendPath, (context) =>
      endpointResponse('Reading the workspace spend over time', 200, () =>
        workspaceSpendTrendFromRequest(context.get('transact'), context.get('zeroContext'), context.req.query()),
      ),
    )
    .get(ownSpendTrendPath, (context) =>
      endpointResponse('Reading own usage over time', 200, () =>
        ownSpendTrendFromRequest(context.get('transact'), context.get('zeroContext'), context.req.query()),
      ),
    )
    .get(historyPath, (context) =>
      endpointResponse('Reading the history period', 200, () =>
        historyPeriodFromRequest(context.get('transact'), context.get('zeroContext')),
      ),
    )
    .post(historyPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Saving the history period', 200, () =>
        historyPeriodFromRequest(context.get('transact'), context.get('zeroContext'), body),
      )
    })
    .get(auditRetentionPath, (context) =>
      endpointResponse('Reading the audit retention', 200, () =>
        auditRetentionFromRequest(context.get('transact'), context.get('zeroContext')),
      ),
    )
    .post(auditRetentionPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Saving the audit retention', 200, () =>
        auditRetentionFromRequest(context.get('transact'), context.get('zeroContext'), body),
      )
    })
    .get(budgetsPath, (context) =>
      endpointResponse('Reading the budgets', 200, () =>
        budgetsFromRequest(context.get('transact'), context.get('zeroContext')),
      ),
    )
    .post(budgetsPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Saving a budget', 200, () =>
        budgetsFromRequest(context.get('transact'), context.get('zeroContext'), body),
      )
    })
    .get(billingPath, (context) =>
      endpointResponse('Reading the plan and billing', 200, () =>
        billingFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings),
      ),
    )
    .get(billingSeatNoticePath, (context) =>
      endpointResponse('Reading whether an invite adds a paid seat', 200, () =>
        seatNoticeFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings),
      ),
    )
    .post(billingCheckoutPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Starting a checkout', 200, () =>
        checkoutFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings, body),
      )
    })
    .post(billingPortalPath, (context) =>
      endpointResponse('Opening the billing portal', 200, () =>
        billingPortalFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings),
      ),
    )
    .post(billingSeatsPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Adding seats', 200, async () => {
        await seatAdditionFromRequest(context.get('transact'), context.get('zeroContext'), body)
        return billingFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings)
      })
    })
    .post(billingRenewalSeatsPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Choosing the seats kept at renewal', 200, async () => {
        await seatsAtRenewalFromRequest(context.get('transact'), context.get('zeroContext'), body)
        return billingFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings)
      })
    })
    .post(billingRuntimeLimitPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Setting the limit on extra runtime hours', 200, async () => {
        await runtimeLimitFromRequest(context.get('transact'), context.get('zeroContext'), body)
        return billingFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings)
      })
    })
    .post(billingSeatPurchaseDismissalPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Dismissing a seat purchase notice', 200, async () => {
        await seatPurchaseDismissalFromRequest(context.get('transact'), context.get('zeroContext'), body)
        return billingFromRequest(context.get('transact'), context.get('zeroContext'), billingSettings)
      })
    })
    .get(ownBudgetPath, (context) =>
      endpointResponse('Reading own budget', 200, () =>
        ownBudgetFromRequest(context.get('transact'), context.get('zeroContext')),
      ),
    )
    .post(`${toolConnectionsPath}/check`, (context) =>
      endpointResponse('Checking tool connections', 204, () =>
        checkToolConnectionsFromRequest(context.get('transact'), context.get('zeroContext'), gatewayOf()),
      ),
    )
    .post(`${toolConnectionsPath}/:tool/:action{connect|refresh|disconnect}`, async (context) => {
      const action = context.req.param('action')
      const response = await endpointResponse('A tool connection request', action === 'connect' ? 200 : 204, () =>
        toolConnectionFromRequest(
          context.get('transact'),
          context.get('zeroContext'),
          gatewayOf(),
          context.req.param('tool'),
          action,
        ),
      )
      return bindConsentToBrowser(response, appOrigin)
    })
    .post(workspaceConnectionsPath, (context) => workspaceConnectionResponse(context, 'add', ''))
    .post(`${workspaceConnectionsPath}/:connectionId/:action{edit|remove|review|access|finish}`, (context) =>
      workspaceConnectionResponse(context, context.req.param('action'), context.req.param('connectionId')),
    )
    .get(ssoSettingsPath, (context) =>
      endpointResponse('Reading the SSO settings', 200, () =>
        readSsoSettings(context.get('database'), context.get('zeroContext'), sso),
      ),
    )
    .get(ssoAddressesPath, (context) =>
      endpointResponse('Reading the addresses to check before enforcing SSO', 200, () =>
        addressesToCheck(context.get('database'), context.get('zeroContext')),
      ),
    )
    .get(ssoPresetPath, (context) =>
      endpointResponse('Reading the sign-in provider of a workspace', 200, () =>
        signInPresetOf(context.get('database'), context.get('zeroContext')),
      ),
    )
    .post(ssoStopPath, (context) =>
      endpointResponse('Stopping the SSO of a workspace', 204, () =>
        stopWorkspaceSso(context.get('database'), context.get('zeroContext'), hasAccountSignIn),
      ),
    )
    .get(domainClaimsPath, (context) =>
      endpointResponse('Reading the domain claims', 200, async () => ({
        claims: await listDomainClaims(context.get('database'), context.get('zeroContext')),
      })),
    )
    .post(domainClaimsPath, rateLimited('domainClaims'), async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Claiming a domain', 200, async () => ({
        claims: await claimDomain(context.get('database'), context.get('zeroContext'), body?.domain),
      }))
    })
    .post(domainClaimVerificationPath, rateLimited('domainClaims'), async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Verifying a domain claim', 200, async () => ({
        claims: await verifyDomainClaim(context.get('database'), resolveTxt, context.get('zeroContext'), body?.domain),
      }))
    })
    .post(domainClaimReleasePath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Releasing a domain claim', 200, async () => ({
        claims: await releaseDomainClaim(context.get('database'), context.get('zeroContext'), body?.domain),
      }))
    })
    .get(spyriaVersionPath, (context) =>
      endpointResponse('Reading the version of Spyria', 200, () =>
        spyriaVersionOf(
          { database: context.get('database'), version, releaseCheck, upgrader, offersUpgrades },
          context.get('zeroContext'),
        ),
      ),
    )
    .post(spyriaUpgradePath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('Starting an upgrade of Spyria', 202, () =>
        upgradeSpyria(
          { database: context.get('database'), version, releaseCheck, upgrader, offersUpgrades },
          context.get('zeroContext'),
          body,
        ),
      )
    })
    .get(githubSettingsPath, (context) =>
      endpointResponse('Reading the GitHub settings', 200, async () => ({
        settings: await readGitHubSettings(context.get('database'), githubDependencies, context.get('zeroContext')),
      })),
    )
    .get(githubConfiguredPath, (context) =>
      endpointResponse('Reading whether GitHub is configured', 200, async () => ({
        configured: await isGitHubConfigured(context.get('database'), context.get('zeroContext')),
      })),
    )
    .post(githubSettingsPath, async (context) => {
      const input = ((await context.req.json().catch(() => null)) ?? {}) as GitHubSettingsInput
      return endpointResponse('Saving the GitHub settings', 200, async () => ({
        settings: await saveGitHubSettings(
          context.get('database'),
          githubDependencies,
          context.get('zeroContext'),
          input,
        ),
      }))
    })
    .post(githubAppManifestPath, async (context) => {
      const { organization } = (await context.req.json().catch(() => null)) ?? {}
      return endpointResponse('Starting the GitHub App creation', 200, () =>
        startGitHubAppCreation(context.get('database'), githubDependencies, context.get('zeroContext'), {
          tokenSecret,
          appOrigin,
          databaseName: context.get('databaseName'),
          organization,
        }),
      )
    })
    .get(githubRepositoriesPath, (context) =>
      endpointResponse('Listing GitHub repositories', 200, async () => ({
        repositories: await memberRepositories(context.get('database'), githubDependencies, context.get('zeroContext')),
      })),
    )
    .get(githubBranchesPath, (context) =>
      endpointResponse('Listing GitHub branches', 200, async () => ({
        branches: await repositoryBranches(
          context.get('database'),
          githubDependencies,
          context.get('zeroContext'),
          context.req.query('repository') ?? '',
        ),
      })),
    )
    .post(devChatsPath, rateLimited('runtimeCreation'), async (context) => {
      const body = await context.req.json().catch(() => null)
      const database = context.get('database')
      const member = context.get('zeroContext')
      return endpointResponse('Creating a dev chat', 201, () =>
        createDevChatFromRequest(context.get('transact'), member, body, {
          branches: (fullName) => repositoryBranches(database, githubDependencies, member, fullName),
        }),
      )
    })
    .get(githubConnectionPath, (context) =>
      endpointResponse('Reading the GitHub connection', 200, async () => ({
        connection: await githubConnectionOf(context.get('database'), githubDependencies, context.get('zeroContext')),
      })),
    )
    .post(`${githubConnectionPath}/:action{connect|disconnect}`, (context) =>
      endpointResponse('A GitHub connection request', 200, async () => {
        const member = context.get('zeroContext')
        const database = context.get('database')
        if (context.req.param('action') === 'disconnect') return void (await disconnectGitHub(database, member))
        return startGitHubConnection(database, githubDependencies, member, {
          tokenSecret,
          callbackUrl: githubCallbackUrl,
          databaseName: context.get('databaseName'),
        })
      }),
    )
    .post(runtimeHostsPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('A runtime host request', 201, () =>
        context.get('transact')((tx) => addRuntimeHostFromRequest(tx, context.get('zeroContext'), body)),
      )
    })
    .post(createdHostsPath, async (context) => {
      const body = await context.req.json().catch(() => null)
      return endpointResponse('A created host request', 201, () =>
        context.get('transact')((tx) => createHostFromRequest(tx, context.get('zeroContext'), body, createdHosts)),
      )
    })
    .get(`${createdHostsPath}/hours`, (context) =>
      endpointResponse('A machine hours request', 200, () =>
        context.get('transact')((tx) => createdHostHoursFromRequest(tx, context.get('zeroContext'))),
      ),
    )
    .post(`${runtimeHostsPath}/:hostId/code`, (context) =>
      endpointResponse('A runtime host request', 200, () =>
        context.get('transact')((tx) =>
          renewClaimCodeFromRequest(tx, context.get('zeroContext'), context.req.param('hostId')),
        ),
      ),
    )
    .post(`${runtimeHostsPath}/:hostId/update`, (context) =>
      endpointResponse('A runtime host update', 200, async () => {
        const host = await context.get('transact')((tx) =>
          updateRuntimeHostFromRequest(tx, context.get('zeroContext'), context.req.param('hostId')),
        )
        await runtimeHosts.updateHost(host, version)
      }),
    )
  return app
}
