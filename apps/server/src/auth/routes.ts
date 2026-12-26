import { FreeWorkspaceAlreadyCreated } from '@spyria/billing/server'
import type { Database } from '@spyria/db/postgres'
import { createBoundedCache, DomainError, log } from '@spyria/kernel'
import {
  type AccountProvider,
  accountIssuerOf,
  accountProvidersOf,
  ClaimedDomainNotInvited,
  domainOfEmail,
  entraObjectIdPattern,
  InstanceBeingSetUp,
  InvitedGuestNeedsAccountSignIn,
  instanceAppFor,
  normalizedEmail,
  OneOrganizationOnly,
  type SignInScope,
  type SsoPreset,
  ssoCanBindByEmail,
  ssoEmailOf,
  ssoSubjectOf,
  WorkspaceLinkNotValid,
  WorkspaceSuspended,
} from '@spyria/workspace/server'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { htmlTextOf } from '../html-text.ts'
import { guestEmailCodeMailOf } from '../mail/guest-email-code-mail.ts'
import type { Mailer } from '../mail/mailer.ts'
import type { FreeWorkspaceLimit, RateLimitName } from '../rate-limits.ts'
import { pageNonceOf } from '../response-security.ts'
import { claimsDomainOf } from './domain-claims.ts'
import {
  consumeGuestEmailCode,
  eligibleGuestWorkspacesOf,
  guestEmailCodeHashOf,
  guestEmailCodeMinutes,
  hasGuestEmailCodeWorkspace,
  keyedHashOf,
  newGuestEmailCode,
  storeGuestEmailCode,
} from './guest-email-codes.ts'
import { createOidc, EmailRefused, type Oidc } from './oidc.ts'
import { isSameSecret } from './same-secret.ts'
import { type Authentication, errorByStatus, issueSessionToken, type SessionClaims } from './session-tokens.ts'
import {
  confirmedEmailOf,
  deleteSession,
  emailOfUser,
  findLiveSessions,
  findMemberSessions,
  hasPendingGuestInvite,
  markGuestEmailCodeSignIns,
  openSessions,
  signInThroughWorkspace,
  signInWithAccount,
  signInWithGuestEmailCode,
  signOutMemberEverywhere,
  suspendedWorkspaceNameOf,
  switchableWorkspacesOf,
  type VerifiedIdentity,
} from './sessions.ts'
import { getSignedCookie, setSignedCookie } from './signed-cookies.ts'
import {
  confirmSsoSettings,
  createFirstWorkspace,
  type FirstWorkspace,
  freeWorkspaceCreatedBy,
  hasNoWorkspace,
  hasWorkspaceSso,
  isSameSignInApp,
  isSelfServeOpen,
  type PendingSso,
  prepareFirstWorkspace,
  prepareSsoSettings,
  type SsoDependencies,
  type SsoProvider,
  workspaceProviderOf,
  workspaceProvidersForEmail,
} from './sso.ts'
import { isWorkspaceLinkUnspent, revokeWorkspaceLink, workspaceLinkKeyOf, workspaceLinkOf } from './workspace-links.ts'

export type AuthMode = 'dex' | 'sso'
type AuthRouteSettings = {
  oidc: Oidc
  redirectUri: string
  authMode: AuthMode
  sso: SsoDependencies
  tokenSecret: string
  appOrigin: string
  deployment: string
  version: string
  hostImage?: string
  createdHostLimit?: number
  setupToken?: string
  database: Database
  authenticate: (authorization: string | undefined) => Promise<Authentication>
  testDatabaseByName?: (databaseName: string) => Database
  rateLimited: (name: RateLimitName, requesterAddressOf?: (context: Context) => Promise<string>) => MiddlewareHandler
  limitFreeWorkspace?: FreeWorkspaceLimit
  requestAddressOf?: (context: Context) => string
  mailer?: Mailer
}
type TestSettings = { db?: string; user?: string; tokenSeconds?: number }
type PopupResult =
  | { status: 'signed_in'; workspaceId?: string }
  | { status: 'not_invited'; email: string }
  | { status: 'no_workspace' }
  | { status: 'failed' }
  | { status: 'refused'; message: string; workspaceId?: string }
type LoginContext = {
  workspaceId?: string
  providerWorkspaceId?: string
  accountProvider?: AccountProvider
  firstWorkspace?: FirstWorkspace
  pendingSso?: PendingSso
}
type SignInProvider = { id: string; kind: SsoPreset; isWorkspaceSso: boolean }
type SameAppSignIn = { opened: readonly SessionClaims[]; joinRefusal?: Error }

const hostOnlyCookiePrefix = '__Host-'
const sessionCookiePrefix = 'spyria_s_'
const loginCookie = 'spyria_login'
const maximumCachedClients = 200
const accountProviderCookie = 'spyria_account_provider'
const accountProviderCookieSeconds = 365 * 24 * 60 * 60
const popupSelfCloseMilliseconds = 10_000
const workspaceProviderPrefix = 'workspace-'
const organizationSignIn: SignInProvider = { id: `${workspaceProviderPrefix}0`, kind: 'oidc', isWorkspaceSso: true }
const setupLinkNeededNotice = new InstanceBeingSetUp().message
const oneOrganizationNotice = new OneOrganizationOnly().message
const untrustedEmailNotice = 'Your provider gave no email address that Spyria can trust for this sign-in'
export const testCookie = 'spyria_test'
const loginCookieSeconds = 5 * 60
const userAgentMaxLength = 512
const refusedGuestEmailCode = 'This code is not valid or has expired: ask for a new one.'
const noOrganizationNoticeOf = (email: string) =>
  `${email} is in no workspace that signs in through its organization: choose another way to sign in.`

const isSecureOrigin = (appOrigin: string) => new URL(appOrigin).hostname !== 'localhost'

export const sessionCookieOptions = (appOrigin: string) =>
  ({
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    secure: isSecureOrigin(appOrigin),
    maxAge: 7 * 24 * 60 * 60,
  }) as const

export const authCookieNameOf = (appOrigin: string, name: string) =>
  isSecureOrigin(appOrigin) ? `${hostOnlyCookiePrefix}${name}` : name

const sessionCookieNamePrefixOf = (appOrigin: string) => authCookieNameOf(appOrigin, sessionCookiePrefix)

const sessionCookieNameOf = (appOrigin: string, workspaceId: string) =>
  `${sessionCookieNamePrefixOf(appOrigin)}${workspaceId}`

export const sessionIdInCookieOf = (context: Context, appOrigin: string, workspaceId: string) =>
  getCookie(context, sessionCookieNameOf(appOrigin, workspaceId))

export const setSessionCookie = (context: Context, appOrigin: string, session: SessionClaims) =>
  setCookie(
    context,
    sessionCookieNameOf(appOrigin, session.workspaceId),
    session.sessionId,
    sessionCookieOptions(appOrigin),
  )

const deleteAuthCookie = (context: Context, appOrigin: string, name: string) =>
  deleteCookie(context, name, sessionCookieOptions(appOrigin))

const domainErrorOnly = (error: unknown) => {
  if (error instanceof DomainError) return error
  throw error
}

const popupTextOf = (result: PopupResult) => {
  if (result.status === 'signed_in' || result.status === 'no_workspace') return 'You are signed in.'
  if (result.status === 'not_invited') return `No workspace has invited ${result.email}.`
  if (result.status === 'refused') return result.message
  return 'Sign-in through your provider did not complete. Try again.'
}

const emailOfBody = async (context: Context) => {
  const body = await context.req.json().catch(() => null)
  return normalizedEmail(typeof body?.email === 'string' ? body.email : '')
}

const userAgentOf = (context: Context) => (context.req.header('user-agent') ?? '').slice(0, userAgentMaxLength)

const workspaceIdOfBody = async (context: Context) => {
  const body = await context.req.json().catch(() => null)
  if (typeof body?.workspaceId !== 'string') throw new HTTPException(400, { message: 'workspaceId is required' })
  return body.workspaceId as string
}

export const createAuthRoutes = ({
  oidc,
  redirectUri,
  authMode,
  sso,
  tokenSecret,
  appOrigin,
  deployment,
  version,
  hostImage,
  createdHostLimit = 0,
  setupToken,
  database,
  authenticate,
  testDatabaseByName,
  rateLimited,
  limitFreeWorkspace,
  requestAddressOf = () => '',
  mailer,
}: AuthRouteSettings) => {
  const { organizations = 'several', billing = 'off', enterpriseUrl, legalLinks } = sso
  const sessionCookieNamePrefix = sessionCookieNamePrefixOf(appOrigin)
  const loginCookieName = authCookieNameOf(appOrigin, loginCookie)
  const accountProviderCookieName = authCookieNameOf(appOrigin, accountProviderCookie)
  const offersFreeWorkspaces = isSelfServeOpen({ billing, organizations })
  const isSetupToken = (given: unknown) => isSameSecret(setupToken, given)
  const workspaceLinkKey = workspaceLinkKeyOf(tokenSecret)
  const workspaceLinkIn = (given: unknown) =>
    authMode === 'sso' ? workspaceLinkOf(workspaceLinkKey, given) : undefined
  const canCreateFromLink = async (scopedDatabase: Database, given: unknown) => {
    const workspaceLink = workspaceLinkIn(given)
    return workspaceLink !== undefined && (await isWorkspaceLinkUnspent(scopedDatabase.$client, workspaceLink))
  }
  const accountProviders = authMode === 'sso' ? accountProvidersOf(sso.instanceApps ?? {}) : []
  const canCreateFreeWorkspace = offersFreeWorkspaces && authMode === 'sso' && accountProviders.length > 0
  const scopeOf = (context: Context, tokenDatabaseName?: string) => {
    const testSettings: TestSettings = testDatabaseByName ? JSON.parse(getCookie(context, testCookie) ?? '{}') : {}
    const databaseName = tokenDatabaseName ?? testSettings.db
    return {
      database: databaseName && testDatabaseByName ? testDatabaseByName(databaseName) : database,
      testUserId: testSettings.user,
      issue: (session: SessionClaims) =>
        issueSessionToken(tokenSecret, session, { databaseName, lifetimeSeconds: testSettings.tokenSeconds }),
    }
  }
  const clients = createBoundedCache<string, Oidc>(maximumCachedClients)
  const cachedClient = (key: string, create: () => Oidc) => {
    const client = clients.get(key) ?? create()
    clients.set(key, client)
    return client
  }
  const providerSettingsOf = (preset: SsoPreset, scope: SignInScope) => ({
    redirectUri,
    emailOf: (claims: Record<string, unknown>) => ssoEmailOf(preset, claims, scope),
    subjectOf: (claims: Record<string, unknown>) => ssoSubjectOf(preset, claims),
    canBindByEmailOf: (claims: Record<string, unknown>) => ssoCanBindByEmail(preset, claims),
  })
  const accountClientOf = (provider: AccountProvider) => {
    const app = sso.instanceApps?.[provider]
    if (!app) throw new Error(`No ${provider} app is configured for accounts`)
    return cachedClient(`account ${provider}`, () =>
      createOidc({
        ...providerSettingsOf(provider, 'account'),
        issuer: accountIssuerOf(provider, sso.instanceApps ?? {}, sso.microsoftLoginOrigin),
        clientId: app.clientId,
        clientSecret: app.clientSecret,
        isIssuerPerTenant: provider === 'microsoft',
      }),
    )
  }
  const workspaceClientOf = async (provider: Omit<SsoProvider, 'workspaceId'>) => {
    const instanceApp = provider.usesInstanceApp ? instanceAppFor(sso.instanceApps ?? {}, provider.preset) : undefined
    if (!instanceApp && !sso.secretBox) throw new Error('SPYRIA_SECRETS_KEY is required in sso mode')
    const clientSecret = instanceApp?.clientSecret ?? (await sso.secretBox?.open(provider.encryptedClientSecret))
    return cachedClient(`workspace ${provider.issuer} ${provider.clientId} ${provider.encryptedClientSecret}`, () =>
      createOidc({
        ...providerSettingsOf(provider.preset, 'workspace'),
        issuer: provider.issuer,
        clientId: instanceApp?.clientId ?? provider.clientId,
        clientSecret,
        providerFetch: sso.issuerFetch,
      }),
    )
  }
  const redirectToProvider = async (context: Context, client: Oidc, loginContext: LoginContext, loginHint?: string) => {
    const { url, login } = await client.authorizationUrl(loginHint || undefined)
    setSignedCookie(context, loginCookieName, JSON.stringify({ ...login, ...loginContext }), tokenSecret, {
      ...sessionCookieOptions(appOrigin),
      maxAge: loginCookieSeconds,
    })
    return context.redirect(url)
  }
  const popup = (context: Context, result: PopupResult, status: 200 | 400 | 401 | 403 | 404 = 200) =>
    context.html(
      `<!doctype html><meta charset="utf-8"><title>Signing in to Spyria</title><p style="font:16px system-ui;margin:2rem">${htmlTextOf(popupTextOf(result))} <a href="${htmlTextOf(appOrigin)}">Return to Spyria</a></p><script nonce="${pageNonceOf(context)}">window.opener?.postMessage(${JSON.stringify(result).replaceAll('<', '\\u003c')}, ${JSON.stringify(appOrigin)});if (window.opener) setTimeout(close, ${popupSelfCloseMilliseconds})</script>`,
      status,
    )
  const isGuestEmailCodeOffered = authMode === 'sso' && mailer !== undefined
  const guestRefusalOf = async (scopedDatabase: Database, email: string) =>
    (await hasPendingGuestInvite(scopedDatabase, email))
      ? new InvitedGuestNeedsAccountSignIn(accountProviders.length > 0, isGuestEmailCodeOffered)
      : undefined
  const refusedPopup = (context: Context, error: Error) =>
    popup(context, { status: 'refused', message: error.message }, 403)
  const completeSignIn = async (
    context: Context,
    scope: ReturnType<typeof scopeOf>,
    {
      userId,
      email,
      workspaceId,
      providerWorkspaceId,
      joinRefusal,
    }: {
      userId?: string
      email: string
      workspaceId?: string
      providerWorkspaceId: string | null
      joinRefusal?: Error
    },
    throughSameApp: SameAppSignIn = { opened: [] },
  ) => {
    const opened = [
      ...(userId === undefined
        ? []
        : await openSessions(scope.database, userId, workspaceId, providerWorkspaceId, userAgentOf(context))),
      ...throughSameApp.opened,
    ]
    for (const session of opened) setSessionCookie(context, appOrigin, session)
    if (opened.length > 0)
      return popup(context, {
        status: 'signed_in',
        ...(workspaceId && opened.some((session) => session.workspaceId === workspaceId) && { workspaceId }),
      })
    const planRefusal = joinRefusal ?? throughSameApp.joinRefusal
    if (planRefusal) return refusedPopup(context, planRefusal)
    const suspendedName = userId && (await suspendedWorkspaceNameOf(scope.database, userId, workspaceId))
    if (suspendedName) return refusedPopup(context, new WorkspaceSuspended(suspendedName))
    if (
      workspaceId === undefined &&
      providerWorkspaceId !== null &&
      (await claimsDomainOf(scope.database, providerWorkspaceId, email))
    )
      return refusedPopup(context, new ClaimedDomainNotInvited(domainOfEmail(email)))
    if (userId === undefined || providerWorkspaceId !== null || workspaceId !== undefined) {
      const guestRefusal = await guestRefusalOf(scope.database, email)
      return guestRefusal ? refusedPopup(context, guestRefusal) : popup(context, { status: 'not_invited', email }, 403)
    }
    return popup(context, { status: 'no_workspace' })
  }
  const signInProvidersFor = async (scopedDatabase: Database, email: string) => {
    const claimingProviders = (await workspaceProvidersForEmail(scopedDatabase, email)).filter(
      ({ isClaiming }) => isClaiming,
    )
    const isClaimed = claimingProviders.length > 0
    const providers: SignInProvider[] = isClaimed
      ? claimingProviders.flatMap((provider, index) =>
          claimingProviders.findIndex((earlier) => isSameSignInApp(earlier, provider)) === index
            ? [{ id: `${workspaceProviderPrefix}${index}`, kind: provider.preset, isWorkspaceSso: true }]
            : [],
        )
      : [
          ...accountProviders.map((provider) => ({ id: provider, kind: provider, isWorkspaceSso: false })),
          ...((await hasWorkspaceSso(scopedDatabase)) ? [organizationSignIn] : []),
        ]
    return { providers, isClaimed }
  }
  const workspaceSignInOf = (provider: Pick<SsoProvider, 'workspaceId' | 'issuer' | 'preset'>) => ({
    workspaceId: provider.workspaceId,
    issuer: provider.issuer,
    currentSubjectPattern: provider.preset === 'microsoft' ? entraObjectIdPattern : undefined,
  })
  const sessionsThroughSameApp = async (
    context: Context,
    scopedDatabase: Database,
    provider: SsoProvider,
    identity: VerifiedIdentity,
    email: string,
  ): Promise<SameAppSignIn> => {
    const sameApp = (await workspaceProvidersForEmail(scopedDatabase, email)).filter(
      (other) => other.workspaceId !== provider.workspaceId && isSameSignInApp(other, provider),
    )
    const opened: SessionClaims[] = []
    let joinRefusal: Error | undefined
    for (const other of sameApp) {
      const signedIn = await signInThroughWorkspace(scopedDatabase, workspaceSignInOf(other), identity, billing).catch(
        domainErrorOnly,
      )
      if (signedIn instanceof Error) continue
      joinRefusal ??= signedIn.joinRefusal
      if (!signedIn.userId) continue
      opened.push(
        ...(await openSessions(
          scopedDatabase,
          signedIn.userId,
          other.workspaceId,
          other.workspaceId,
          userAgentOf(context),
        )),
      )
    }
    return { opened, joinRefusal }
  }
  const sessionIdByWorkspaceOf = (context: Context) =>
    Object.entries(getCookie(context)).flatMap(([name, sessionId]) =>
      name.startsWith(sessionCookieNamePrefix)
        ? [[name.slice(sessionCookieNamePrefix.length), sessionId] as [string, string]]
        : [],
    )
  const signedInEmailOf = async (context: Context, scopedDatabase: Database) => {
    const [session] = await findLiveSessions(scopedDatabase, sessionIdByWorkspaceOf(context))
    return session ? await emailOfUser(scopedDatabase, session.userId) : ''
  }
  const lastAccountProviderOf = (context: Context) =>
    accountProviders.find((provider) => provider === getCookie(context, accountProviderCookieName)) ??
    accountProviders[0]
  const redirectToAccountProvider = (
    context: Context,
    provider: AccountProvider,
    loginContext: LoginContext,
    loginHint?: string,
  ) => {
    setCookie(context, accountProviderCookieName, provider, {
      ...sessionCookieOptions(appOrigin),
      maxAge: accountProviderCookieSeconds,
    })
    return redirectToProvider(
      context,
      accountClientOf(provider),
      { ...loginContext, accountProvider: provider },
      loginHint,
    )
  }
  const signInThroughProviderOf = async (
    context: Context,
    scopedDatabase: Database,
    { workspaceId, email, providerId }: { workspaceId?: string; email: string; providerId: string },
  ) => {
    const workspaceProvider = async (providerWorkspaceId: string | undefined, loginHint = email) => {
      const provider = providerWorkspaceId && (await workspaceProviderOf(scopedDatabase, providerWorkspaceId))
      return provider
        ? redirectToProvider(
            context,
            await workspaceClientOf(provider),
            { workspaceId, providerWorkspaceId },
            loginHint,
          )
        : undefined
    }
    if (workspaceId) {
      const accountProvider = lastAccountProviderOf(context)
      const knownEmail = email || (await signedInEmailOf(context, scopedDatabase))
      const claimingProvider = knownEmail
        ? (await workspaceProvidersForEmail(scopedDatabase, knownEmail)).find(({ isClaiming }) => isClaiming)
        : undefined
      return (
        (await workspaceProvider(workspaceId)) ??
        (await workspaceProvider(claimingProvider?.workspaceId, knownEmail)) ??
        (accountProvider && redirectToAccountProvider(context, accountProvider, { workspaceId }))
      )
    }
    if (providerId.startsWith(workspaceProviderPrefix)) {
      const index = Number(providerId.slice(workspaceProviderPrefix.length))
      const redirected = await workspaceProvider(
        (await workspaceProvidersForEmail(scopedDatabase, email))[index]?.workspaceId,
      )
      return (
        redirected ??
        (email ? popup(context, { status: 'refused', message: noOrganizationNoticeOf(email) }, 403) : undefined)
      )
    }
    const accountProvider = accountProviders.find((provider) => provider === providerId)
    return accountProvider && redirectToAccountProvider(context, accountProvider, {}, email)
  }
  const clientOfLogin = async (scopedDatabase: Database, loginContext: LoginContext) => {
    const { firstWorkspace, pendingSso, providerWorkspaceId, accountProvider } = loginContext
    if (authMode === 'dex') return { client: oidc }
    if (firstWorkspace)
      return {
        client: firstWorkspace.provider
          ? await workspaceClientOf(firstWorkspace.provider)
          : accountClientOf(firstWorkspace.accountProvider),
      }
    if (pendingSso) return { client: await workspaceClientOf(pendingSso.provider) }
    if (providerWorkspaceId) {
      const provider = await workspaceProviderOf(scopedDatabase, providerWorkspaceId)
      return { client: provider && (await workspaceClientOf(provider)), provider }
    }
    return { client: accountProvider && accountClientOf(accountProvider) }
  }
  const setupTokenLimited = rateLimited('setupToken')
  const setupLinkLimited: MiddlewareHandler = (context, next) =>
    context.req.query('setup') === undefined ? next() : setupTokenLimited(context, next)
  const sessionIdOf = (context: Context, workspaceId: string) =>
    sessionIdInCookieOf(context, appOrigin, workspaceId) ?? ''
  const isSameOrigin = (context: Context) => context.req.header('origin') === appOrigin
  const isStartedHere = (context: Context) =>
    ['same-origin', 'none', undefined].includes(context.req.header('sec-fetch-site'))
  const asMember = async (
    context: Context,
    act: (
      member: Extract<Authentication, { status: 200 }> & { scope: ReturnType<typeof scopeOf> },
    ) => Promise<Response>,
  ) => {
    const authentication = await authenticate(context.req.header('authorization'))
    if (authentication.status !== 200)
      return context.json({ error: errorByStatus[authentication.status] }, authentication.status)
    return act({ ...authentication, scope: scopeOf(context, authentication.databaseName) })
  }

  const openFreeWorkspaceAfterRefusal = async (
    context: Context,
    scope: ReturnType<typeof scopeOf>,
    identity: VerifiedIdentity,
    refusal: Error,
  ) => {
    const signedIn = await signInWithAccount(scope.database, identity, billing).catch(domainErrorOnly)
    const userId = signedIn instanceof Error ? undefined : signedIn.userId
    const workspaceId = userId && (await freeWorkspaceCreatedBy(scope.database, userId))
    const opened = workspaceId
      ? await openSessions(scope.database, userId, workspaceId, null, userAgentOf(context))
      : []
    for (const session of opened) setSessionCookie(context, appOrigin, session)
    return popup(
      context,
      { status: 'refused', message: refusal.message, ...(opened.length > 0 && workspaceId && { workspaceId }) },
      403,
    )
  }

  const sendGuestEmailCode = async (scopedDatabase: Database, email: string) => {
    const workspaces = await eligibleGuestWorkspacesOf(scopedDatabase, email)
    if (!mailer || workspaces.length === 0) return
    const code = newGuestEmailCode()
    await storeGuestEmailCode(scopedDatabase, {
      email,
      workspaceIds: workspaces.map(({ workspaceId }) => workspaceId),
      codeHash: guestEmailCodeHashOf(tokenSecret, email, code),
    })
    const mail = guestEmailCodeMailOf({
      to: email,
      code,
      hostname: new URL(appOrigin).hostname,
      workspaceNames: workspaces.map(({ name }) => name),
      minutes: guestEmailCodeMinutes,
    })
    await mailer.send(mail)
  }
  const signInWithEmailCode = async (context: Context, scopedDatabase: Database, email: string, code: string) => {
    const codeWorkspaceIds = await consumeGuestEmailCode(
      scopedDatabase,
      email,
      guestEmailCodeHashOf(tokenSecret, email, code),
    )
    const workspaceIds = (await eligibleGuestWorkspacesOf(scopedDatabase, email))
      .map(({ workspaceId }) => workspaceId)
      .filter((workspaceId) => codeWorkspaceIds.includes(workspaceId))
    const signedIn =
      workspaceIds.length > 0 ? await signInWithGuestEmailCode(scopedDatabase, email, workspaceIds, billing) : undefined
    if (!signedIn) return { opened: [] }
    const opened = []
    for (const workspaceId of workspaceIds)
      opened.push(...(await openSessions(scopedDatabase, signedIn.userId, workspaceId, null, userAgentOf(context))))
    return { opened, joinRefusal: signedIn.joinRefusal }
  }

  return new Hono()
    .use('/:action{renew|logout}', async (context, next) => {
      if (!isSameOrigin(context) || context.req.header('x-spyria-csrf') !== '1')
        return context.json({ error: 'forbidden' }, 403)
      await next()
    })
    .get('/mode', setupLinkLimited, async (context) => {
      const isBeingSetUp = authMode === 'sso' && (await hasNoWorkspace(scopeOf(context).database.$client))
      const setup = context.req.query('setup')
      const servesOneOrganization = authMode === 'sso' && organizations === 'one'
      return context.json({
        authMode,
        isBeingSetUp,
        organizations,
        billing,
        ...(enterpriseUrl && { enterpriseUrl }),
        ...(legalLinks && { legalLinks }),
        canCreateWorkspace: isBeingSetUp
          ? isSetupToken(setup)
          : !servesOneOrganization && (await canCreateFromLink(scopeOf(context).database, setup)),
        ...(!isBeingSetUp && servesOneOrganization && setup !== undefined && { setupNotice: oneOrganizationNotice }),
        canCreateFreeWorkspace: canCreateFreeWorkspace && !isBeingSetUp,
        accountProviders,
        callbackOrigin: new URL(redirectUri).origin,
        instanceApps: accountProviders,
      })
    })
    .get('/providers', rateLimited('emailRouting'), async (context) => {
      const email = normalizedEmail(context.req.query('email') ?? '')
      if (authMode !== 'sso') return context.json({ providers: [], hasAccountSignIn: true, emailCode: false })
      const { database: scopedDatabase } = scopeOf(context)
      const { providers, isClaimed } = await signInProvidersFor(scopedDatabase, email)
      return context.json({
        providers,
        hasAccountSignIn: accountProviders.length > 0,
        emailCode: isGuestEmailCodeOffered && !isClaimed && (await hasGuestEmailCodeWorkspace(scopedDatabase)),
      })
    })
    .post('/first-workspace', rateLimited('workspaceCreation'), async (context) => {
      if (authMode !== 'sso' || !isSameOrigin(context)) return context.json({ error: 'forbidden' }, 403)
      const form = await context.req.parseBody()
      const workspaceLink = isSetupToken(form.setupToken) ? undefined : workspaceLinkIn(form.setupToken)
      const isSelfServe = offersFreeWorkspaces && !form.setupToken
      if (!isSetupToken(form.setupToken) && !workspaceLink && !isSelfServe) {
        const message = (await hasNoWorkspace(scopeOf(context).database.$client))
          ? setupLinkNeededNotice
          : organizations === 'one'
            ? oneOrganizationNotice
            : new WorkspaceLinkNotValid().message
        return popup(context, { status: 'refused', message }, 403)
      }
      const firstWorkspace = await prepareFirstWorkspace(scopeOf(context).database, sso, form, accountProviders, {
        workspaceLink,
        isSelfServe,
      }).catch(domainErrorOnly)
      if (firstWorkspace instanceof Error)
        return popup(context, { status: 'refused', message: firstWorkspace.message }, 400)
      const client = firstWorkspace.provider
        ? await workspaceClientOf(firstWorkspace.provider)
        : accountClientOf(firstWorkspace.accountProvider)
      return redirectToProvider(context, client, { firstWorkspace })
    })
    .post('/workspace-links/revoke', rateLimited('workspaceCreation'), async (context) => {
      const body = await context.req.json().catch(() => null)
      const workspaceLink = workspaceLinkIn(body?.link)
      if (!workspaceLink) return context.json({ error: 'workspace_link_not_valid' }, 400)
      return context.json({ status: await revokeWorkspaceLink(scopeOf(context).database.$client, workspaceLink) })
    })
    .post('/workspace-sso', rateLimited('ssoChanges'), async (context) => {
      if (authMode !== 'sso' || !isSameOrigin(context)) return context.json({ error: 'forbidden' }, 403)
      const form = await context.req.parseBody()
      const workspaceId = typeof form.workspaceId === 'string' ? form.workspaceId : ''
      const { database: scopedDatabase } = scopeOf(context)
      const [session] = await findLiveSessions(scopedDatabase, [[workspaceId, sessionIdOf(context, workspaceId)]])
      if (!session) return popup(context, { status: 'failed' }, 401)
      const pendingSso = await prepareSsoSettings(scopedDatabase, sso, session, form).catch(domainErrorOnly)
      if (pendingSso instanceof Error) return popup(context, { status: 'refused', message: pendingSso.message }, 400)
      return redirectToProvider(context, await workspaceClientOf(pendingSso.provider), { pendingSso }, pendingSso.email)
    })
    .get('/login', rateLimited('emailRouting'), async (context) => {
      if (!isStartedHere(context)) return context.json({ error: 'forbidden' }, 403)
      const scope = scopeOf(context)
      const workspaceId = context.req.query('workspace')
      if (scope.testUserId)
        return completeSignIn(context, scope, {
          userId: scope.testUserId,
          email: '',
          workspaceId,
          providerWorkspaceId: null,
        })
      if (authMode === 'dex') return redirectToProvider(context, oidc, { workspaceId })
      if (await hasNoWorkspace(scope.database.$client))
        return popup(context, { status: 'refused', message: setupLinkNeededNotice }, 403)
      const redirected = await signInThroughProviderOf(context, scope.database, {
        workspaceId,
        email: normalizedEmail(context.req.query('email') ?? ''),
        providerId: context.req.query('provider') ?? '',
      })
      return redirected ?? popup(context, { status: 'failed' }, 404)
    })
    .get('/callback', rateLimited('signInCallback'), async (context) => {
      const signedLogin = getSignedCookie(context, tokenSecret, loginCookieName)
      deleteAuthCookie(context, appOrigin, loginCookieName)
      const { workspaceId, providerWorkspaceId, accountProvider, firstWorkspace, pendingSso, ...login } = signedLogin
        ? (JSON.parse(signedLogin) as LoginContext & { state: string; nonce: string; codeVerifier: string })
        : ({} as LoginContext & { state: string; nonce: string; codeVerifier: string })
      const scope = scopeOf(context)
      const { client, provider } = signedLogin
        ? await clientOfLogin(scope.database, { firstWorkspace, pendingSso, providerWorkspaceId, accountProvider })
        : { client: undefined, provider: undefined }
      const identity: VerifiedIdentity | Error | undefined = client
        ? await client
            .verifiedIdentityOf(new URL(context.req.url), login)
            .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
        : undefined
      if (identity === undefined || identity instanceof Error) {
        log.warn({
          event: 'auth.callback_failed',
          body: 'Sign-in through the provider did not complete',
          attributes: { 'spyria.auth.provider': provider?.issuer ?? accountProvider ?? 'none' },
          error: identity ?? new Error('No sign-in started in this browser is waiting for this answer'),
        })
        return identity instanceof EmailRefused
          ? popup(context, { status: 'refused', message: untrustedEmailNotice }, 400)
          : popup(context, { status: 'failed' }, 400)
      }
      const signedIn = await (firstWorkspace
        ? createFirstWorkspace(scope.database, firstWorkspace, identity, {
            ...sso,
            limitFreeWorkspace: () => limitFreeWorkspace?.(requestAddressOf(context)),
          }).then((created) => ({
            ...created,
            email: confirmedEmailOf(identity),
            providerWorkspaceId: firstWorkspace.provider ? created.workspaceId : null,
          }))
        : pendingSso
          ? confirmSsoSettings(scope.database, pendingSso, identity).then((confirmed) => ({
              ...confirmed,
              email: confirmedEmailOf(identity),
              providerWorkspaceId: confirmed.workspaceId,
            }))
          : provider
            ? signInThroughWorkspace(scope.database, workspaceSignInOf(provider), identity, billing).then((user) => ({
                ...user,
                workspaceId,
                providerWorkspaceId: provider.workspaceId,
              }))
            : signInWithAccount(scope.database, identity, billing).then((user) => ({
                ...user,
                workspaceId,
                providerWorkspaceId: null,
              }))
      ).catch(domainErrorOnly)
      if (signedIn instanceof FreeWorkspaceAlreadyCreated)
        return openFreeWorkspaceAfterRefusal(context, scope, identity, signedIn)
      if (signedIn instanceof Error)
        return refusedPopup(
          context,
          (identity.confirmedEmail &&
            (await guestRefusalOf(scope.database, normalizedEmail(identity.confirmedEmail)))) ||
            signedIn,
        )
      const throughSameApp =
        provider && workspaceId === undefined
          ? await sessionsThroughSameApp(context, scope.database, provider, identity, signedIn.email)
          : { opened: [] }
      return completeSignIn(context, scope, signedIn, throughSameApp)
    })
    .post(
      '/email-code',
      rateLimited('emailCodeRequests'),
      rateLimited('emailCodeRequestsPerEmail', emailOfBody),
      async (context) => {
        if (!isGuestEmailCodeOffered) return context.json({ error: 'not_found' }, 404)
        if (!isSameOrigin(context)) return context.json({ error: 'forbidden' }, 403)
        sendGuestEmailCode(scopeOf(context).database, await emailOfBody(context)).catch((error: unknown) =>
          log.warn({ event: 'auth.email_code_not_sent', body: 'A sign-in code could not be emailed', error }),
        )
        return context.body(null, 202)
      },
    )
    .post(
      '/email-code/verify',
      rateLimited('emailCodeChecks'),
      rateLimited('emailCodeChecksPerEmail', emailOfBody),
      async (context) => {
        if (!isGuestEmailCodeOffered) return context.json({ error: 'not_found' }, 404)
        if (!isSameOrigin(context)) return context.json({ error: 'forbidden' }, 403)
        const email = await emailOfBody(context)
        const body = await context.req.json().catch(() => null)
        const code = typeof body?.code === 'string' ? body.code.replace(/\s/g, '') : ''
        const { database: scopedDatabase } = scopeOf(context)
        const { opened, joinRefusal } = await signInWithEmailCode(context, scopedDatabase, email, code)
        if (opened.length === 0 && joinRefusal)
          return context.json({ status: 'refused', message: joinRefusal.message }, 403)
        if (opened.length === 0) {
          log.warn({
            event: 'auth.email_code_refused',
            body: 'A sign-in code sent by email was refused',
            attributes: { 'spyria.auth.email_hash': keyedHashOf(tokenSecret, email).slice(0, 16) },
          })
          return context.json({ status: 'refused', message: refusedGuestEmailCode }, 401)
        }
        await markGuestEmailCodeSignIns(scopedDatabase, opened)
        for (const session of opened) setSessionCookie(context, appOrigin, session)
        return context.json({ status: 'signed_in' })
      },
    )
    .get('/sessions', async (context) => {
      const scope = scopeOf(context)
      const liveSessions = await findLiveSessions(scope.database, sessionIdByWorkspaceOf(context))
      const userId = liveSessions.toSorted((first, second) => +second.createdAt - +first.createdAt)[0]?.userId
      if (!userId) return context.json({ sessions: [] })
      const userSessions = liveSessions.filter((session) => session.userId === userId)
      const [sessions, workspaces] = await Promise.all([
        Promise.all(userSessions.map(scope.issue)),
        switchableWorkspacesOf(scope.database, userId, userSessions),
      ])
      return context.json({ userId, sessions, workspaces, deployment, version, hostImage, createdHostLimit })
    })
    .post('/renew', async (context) => {
      const workspaceId = await workspaceIdOfBody(context)
      const scope = scopeOf(context)
      const [session] = await findLiveSessions(scope.database, [[workspaceId, sessionIdOf(context, workspaceId)]])
      return session ? context.json(await scope.issue(session)) : context.json({ error: 'unauthorized' }, 401)
    })
    .post('/logout', async (context) => {
      const workspaceId = await workspaceIdOfBody(context)
      const { database } = scopeOf(context)
      const sessionId = sessionIdOf(context, workspaceId)
      await deleteSession(database, workspaceId, sessionId)
      deleteAuthCookie(context, appOrigin, sessionCookieNameOf(appOrigin, workspaceId))
      return context.body(null, 204)
    })
    .get('/active-sessions', (context) =>
      asMember(context, async ({ context: { workspaceId, userId }, sessionId: currentSessionId, scope }) => {
        const sessions = await findMemberSessions(scope.database, workspaceId, userId)
        return context.json({
          sessions: sessions.map(({ sessionId, userAgent, signedInAt }) => ({
            userAgent,
            signedInAt,
            isCurrent: sessionId === currentSessionId,
          })),
        })
      }),
    )
    .post('/sign-out-everywhere', (context) =>
      asMember(context, async ({ context: { workspaceId, userId }, scope }) => {
        await signOutMemberEverywhere(scope.database, workspaceId, userId)
        deleteAuthCookie(context, appOrigin, sessionCookieNameOf(appOrigin, workspaceId))
        return context.body(null, 204)
      }),
    )
}
