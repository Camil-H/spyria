import type { WorkspaceId } from '@spyria/kernel'
import {
  AppUpdatedScreen,
  forgetFailedStartups,
  reloadAfterFailedStartup,
  reloadOnceWhenAppFileIsGone,
  ServerRefusedScreen,
  ServerUnreachableScreen,
  SignInScreen,
  WorkspaceLoadingScreen,
} from '@spyria/workspace'
import { createRoot } from 'react-dom/client'
import {
  isServerUp,
  loadAuthMode,
  loadSessions,
  requestEmailCode,
  ServerRefused,
  ServerUnreachable,
  sharedAuthMode,
  signInWithEmail,
  signInWithEmailCode,
  signInWithPopup,
  submitInPopup,
} from './app/auth.ts'
import './app/styles.css'

const root = createRoot(document.getElementById('root') as HTMLElement)
window.addEventListener('vite:preloadError', (failedLoad) =>
  reloadOnceWhenAppFileIsGone(failedLoad, () => root.render(<AppUpdatedScreen />)),
)
const signedInBeforeKey = 'spyria.signed-in-before'
const appModules = () => Promise.all([import('./app/factory.ts'), import('./app/Shell.tsx')])
const hasSignedInBefore = () => {
  try {
    return localStorage.getItem(signedInBeforeKey) === '1'
  } catch {
    return false
  }
}
const rememberSignedIn = () => {
  try {
    localStorage.setItem(signedInBeforeKey, '1')
  } catch {}
}
const earlyAppModules = hasSignedInBefore() ? appModules() : undefined
const slowWorkspaceLoadMilliseconds = 10_000
const sessionEndedNotice = 'Your session ended while your workspace was opening. Sign in again.'
const sessionMissing = {
  status: 'refused',
  message: 'Sign-in finished without opening your workspace. Try again.',
} as const

const startPath = '/start'
const startSearch = new URLSearchParams(location.search)
const isStartLink = location.pathname === startPath
const asksForTeam = isStartLink && startSearch.get('plan') === 'team'

const openApp = async (preferredWorkspaceId?: WorkspaceId) => {
  const loaded = await loadSessions()
  if (!loaded.userId) return 'signed_out'
  const { userId, sessions, workspaces, ...instance } = loaded
  const defaultSession = sessions.find(({ workspaceId }) => workspaceId === preferredWorkspaceId) ?? sessions[0]
  if (!defaultSession) return 'signed_out'
  const [{ createApp }, { App }] = await (earlyAppModules ?? appModules())
  rememberSignedIn()
  const slowLoadTimer = setTimeout(() => root.render(<WorkspaceLoadingScreen />), slowWorkspaceLoadMilliseconds)
  const app = await createApp(userId, defaultSession.workspaceId, sessions, workspaces, instance).finally(() =>
    clearTimeout(slowLoadTimer),
  )
  if (!app) return 'session_ended'
  root.render(<App app={app} />)
  return 'opened'
}

type SignInResult = Awaited<ReturnType<typeof signInWithEmail>>

const openAppWhenSignedIn = async (result: SignInResult) => {
  if (result.status !== 'signed_in') return result
  const opened = await openApp(result.workspaceId)
  if (opened === 'opened') return result
  if (opened !== 'session_ended') return sessionMissing
  await showSignIn(sessionEndedNotice)
  return { status: 'refused', message: sessionEndedNotice } as const
}

const landingPathOf = (workspaceId: WorkspaceId, opensPlans: boolean) =>
  opensPlans ? `/w/${workspaceId}/settings/billing` : `/w/${workspaceId}`

const openCreatedWorkspace = async (result: SignInResult) => {
  if (result.status === 'signed_in' && result.workspaceId)
    history.replaceState(null, '', landingPathOf(result.workspaceId, asksForTeam))
  return openAppWhenSignedIn(result)
}

const openWorkspace = (workspaceId: WorkspaceId) => {
  history.replaceState(null, '', landingPathOf(workspaceId, asksForTeam))
  return openAppWhenSignedIn({ status: 'signed_in', workspaceId })
}

const showSignIn = async (notice?: string, signedInWorkspaceId?: WorkspaceId) => {
  const setupToken = startSearch.get('setup') ?? undefined
  const {
    authMode,
    isBeingSetUp,
    canCreateWorkspace,
    canCreateFreeWorkspace,
    legalLinks,
    accountProviders,
    instanceApps,
    callbackOrigin,
    setupNotice,
  } = await loadAuthMode(setupToken)
  root.render(
    <SignInScreen
      isEmailFirst={authMode === 'sso'}
      isBeingSetUp={isBeingSetUp}
      canCreateWorkspace={canCreateWorkspace}
      canCreateFreeWorkspace={canCreateFreeWorkspace}
      startsWithFreeWorkspace={isStartLink}
      asksForTeam={asksForTeam}
      signedInWorkspaceId={signedInWorkspaceId}
      legalLinks={legalLinks}
      setupToken={setupToken}
      accountProviders={accountProviders}
      instanceApps={instanceApps}
      callbackOrigin={callbackOrigin}
      notice={notice ?? setupNotice}
      signInWithEmail={async (email) => openAppWhenSignedIn(await signInWithEmail(email))}
      requestEmailCode={requestEmailCode}
      signInWithEmailCode={async (email, code) => openAppWhenSignedIn(await signInWithEmailCode(email, code))}
      signIn={async (target) => openAppWhenSignedIn(await signInWithPopup(target))}
      createFirstWorkspace={async (form) => openCreatedWorkspace(await submitInPopup(form, '/auth/first-workspace'))}
      openWorkspace={(workspaceId) => openWorkspace(workspaceId as WorkspaceId)}
    />,
  )
}

const startsFreeWorkspace = async () => isStartLink && (await sharedAuthMode()).canCreateFreeWorkspace

const boot = async () => {
  if (await startsFreeWorkspace()) {
    const [signedInSession] = (await loadSessions()).sessions
    return showSignIn(undefined, signedInSession?.workspaceId)
  }
  const opened = await openApp()
  if (opened !== 'opened') await showSignIn(opened === 'session_ended' ? sessionEndedNotice : undefined)
}

await boot().then(
  () => forgetFailedStartups(),
  async (error: unknown) => {
    if (error instanceof ServerRefused) return root.render(<ServerRefusedScreen message={error.message} />)
    if (!(error instanceof ServerUnreachable)) throw error
    console.error(error)
    const reloadWhenServerAnswers = reloadAfterFailedStartup({ isServerUp })
    root.render(<ServerUnreachableScreen opensByItself={reloadWhenServerAnswers !== undefined} />)
    await reloadWhenServerAnswers?.()
  },
)
