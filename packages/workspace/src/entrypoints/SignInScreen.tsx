import { buttonClass, fieldClass, focusRing, ghostButtonClass, labelClass, unexpectedFailureMessage } from '@spyria/ui'
import { type SubmitEvent, useState } from 'react'
import { TermsNotAccepted } from '../domain/errors.ts'
import type { LegalLinks } from '../domain/legal-links.ts'
import type { AccountProvider, SsoPreset } from '../domain/sso.ts'
import { AuthScreen } from './AuthScreen.tsx'
import { ProviderSignInButton } from './ProviderSignInButton.tsx'
import { continueLabelOf, emptyProvider, isInstanceAppIn, ProviderFields } from './SignInSection.tsx'

type SignInProvider = { id: string; kind: SsoPreset; isWorkspaceSso: boolean }
type SignInOutcome = {
  status: string
  email?: string
  hasAccountSignIn?: boolean
  emailCode?: boolean
  message?: string
  workspaceId?: string
  providers?: readonly SignInProvider[]
}

const accountProviderLabels: Record<AccountProvider, string> = {
  google: 'Sign in with Google',
  microsoft: 'Sign in with Microsoft',
  oidc: 'Continue with single sign-on',
}
const workspaceProviderLabels: Record<SsoPreset, string> = {
  google: "Continue with your organization's Google Workspace",
  microsoft: "Continue with your organization's Microsoft Entra",
  oidc: "Continue with your organization's sign-in",
}

const noWorkspaceNotice =
  'You are signed in, but no workspace of yours opens with this account: ask an Admin to invite this address.'
const noWorkspaceFreeNotice =
  'No workspace has invited this address yet. Create your own free workspace, or ask an Admin of an existing one to invite this address.'

export const noWorkspaceNoticeOf = (offersFreeWorkspace: boolean) =>
  offersFreeWorkspace ? noWorkspaceFreeNotice : noWorkspaceNotice

export const refusalOf = (outcome: SignInOutcome) => {
  if (outcome.status === 'not_invited' && outcome.emailCode)
    return `If a workspace invited ${outcome.email} as a guest, sign in with a code sent to this address.`
  if (outcome.status === 'not_invited')
    return outcome.hasAccountSignIn === false
      ? `No workspace has invited ${outcome.email} to sign in here. Guests sign in with Google or Microsoft, which this Spyria does not offer yet: if you were invited as a guest, tell the person who invited you.`
      : `No workspace has invited ${outcome.email}`
  if (outcome.status === 'no_workspace') return noWorkspaceNotice
  if (outcome.status === 'failed') return 'Sign-in through your provider did not complete. Try again.'
  if (outcome.status === 'refused') return outcome.message
}

const creationRefusalOf = (outcome: SignInOutcome) =>
  outcome.status === 'failed'
    ? 'Sign-in through your provider did not complete: no workspace was created'
    : refusalOf(outcome)

export const outcomeOrFailureOf = async (attempt: () => Promise<SignInOutcome>): Promise<SignInOutcome> => {
  try {
    return await attempt()
  } catch (error) {
    console.error(error)
    return { status: 'refused', message: unexpectedFailureMessage }
  }
}

const codeSentNotice = 'If this address was invited as a guest, a code is on its way. It is valid 10 minutes.'

const labelOf = (provider: SignInProvider) =>
  provider.isWorkspaceSso ? workspaceProviderLabels[provider.kind] : accountProviderLabels[provider.kind]

type CreationOrigin = 'setup' | 'link' | 'free'

const creationDescriptions: Record<CreationOrigin, string> = {
  setup: 'No workspace exists on this Spyria yet. You become its Admin.',
  link: 'This link creates one workspace, once. You become its Admin.',
  free: 'Your workspace starts on the free plan. You become its Admin.',
}
const teamCreationDescription =
  'Your workspace starts on the free plan, then shows you the Team plan to upgrade to. You become its Admin.'
const legalLinkClass = `text-ink underline ${focusRing}`

const SignedInChoice = ({
  asksForTeam,
  openWorkspace,
  createAnother,
}: {
  asksForTeam: boolean
  openWorkspace: () => Promise<SignInOutcome>
  createAnother: () => void
}) => {
  const [isOpening, setIsOpening] = useState(false)
  const [refusal, setRefusal] = useState<string>()
  const open = async () => {
    setIsOpening(true)
    const outcome = await outcomeOrFailureOf(openWorkspace)
    setIsOpening(false)
    setRefusal(refusalOf(outcome))
  }
  return (
    <AuthScreen
      title="You are already signed in"
      description={
        asksForTeam
          ? 'You can move your workspace to the Team plan from its plan and billing settings. Most teams need only one workspace.'
          : 'Do you still want to create another workspace?'
      }
    >
      <button type="button" className={buttonClass} disabled={isOpening} onClick={open}>
        {asksForTeam ? 'See the Team plan for your workspace' : 'Open your workspace'}
      </button>
      <button type="button" className={ghostButtonClass} disabled={isOpening} onClick={createAnother}>
        Create another workspace
      </button>
      {refusal && <p className="text-sm text-muted">{refusal}</p>}
    </AuthScreen>
  )
}

const NoWorkspaceChoice = ({
  offersFreeWorkspace,
  createFreeWorkspace,
  signInAgain,
}: {
  offersFreeWorkspace: boolean
  createFreeWorkspace: () => void
  signInAgain: () => void
}) => (
  <AuthScreen title="You have no workspace yet" description={noWorkspaceNoticeOf(offersFreeWorkspace)}>
    {offersFreeWorkspace && (
      <button type="button" className={buttonClass} onClick={createFreeWorkspace}>
        Create a free workspace
      </button>
    )}
    <button type="button" className={offersFreeWorkspace ? ghostButtonClass : buttonClass} onClick={signInAgain}>
      Sign in with another account
    </button>
  </AuthScreen>
)

const LegalLinksAcceptance = ({ termsUrl, privacyUrl }: LegalLinks) => (
  <label className="flex items-start gap-2 text-sm text-muted">
    <input type="checkbox" name="acceptsTerms" value="yes" className="mt-1" />
    <span>
      I accept the{' '}
      <a href={termsUrl} target="_blank" rel="noreferrer" className={legalLinkClass}>
        Terms of Service
      </a>{' '}
      and the{' '}
      <a href={privacyUrl} target="_blank" rel="noreferrer" className={legalLinkClass}>
        Privacy Policy
      </a>
    </span>
  </label>
)

const hasAcceptedLegalLinks = (form: HTMLFormElement) => {
  const acceptance = form.elements.namedItem('acceptsTerms')
  return !(acceptance instanceof HTMLInputElement) || acceptance.checked
}

const FirstWorkspaceForm = ({
  origin,
  setupToken,
  accountProviders,
  instanceApps,
  callbackOrigin,
  createFirstWorkspace,
  openWorkspace,
  backToSignIn,
  backLabel = 'Back to sign in',
  legalLinks,
  asksForTeam = false,
}: {
  origin: CreationOrigin
  setupToken?: string
  accountProviders: readonly AccountProvider[]
  instanceApps: readonly SsoPreset[]
  callbackOrigin: string
  createFirstWorkspace: (form: HTMLFormElement) => Promise<SignInOutcome>
  openWorkspace?: (workspaceId: string) => Promise<SignInOutcome>
  backToSignIn?: () => void
  backLabel?: string
  legalLinks?: LegalLinks
  asksForTeam?: boolean
}) => {
  const [isCreating, setIsCreating] = useState(false)
  const [usesOwnProvider, setUsesOwnProvider] = useState(origin !== 'free' && accountProviders.length === 0)
  const [provider, setProvider] = useState(emptyProvider)
  const [clientSecret, setClientSecret] = useState('')
  const [usesInstanceApp, setUsesInstanceApp] = useState(true)
  const [refusal, setRefusal] = useState<string>()
  const [openableWorkspaceId, setOpenableWorkspaceId] = useState<string>()
  const settle = (outcome: SignInOutcome) => {
    setIsCreating(false)
    setRefusal(creationRefusalOf(outcome))
    setOpenableWorkspaceId(outcome.status === 'refused' ? outcome.workspaceId : undefined)
  }
  const create = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = event.currentTarget
    if (!hasAcceptedLegalLinks(form)) return setRefusal(new TermsNotAccepted().message)
    const chosen = form.elements.namedItem('accountProvider')
    if (chosen instanceof HTMLInputElement)
      chosen.value = (event.nativeEvent as globalThis.SubmitEvent).submitter?.getAttribute('value') ?? ''
    setIsCreating(true)
    settle(await outcomeOrFailureOf(() => createFirstWorkspace(form)))
  }
  const openCreatedWorkspace = async (workspaceId: string) => {
    if (!openWorkspace) return
    setIsCreating(true)
    settle(await outcomeOrFailureOf(() => openWorkspace(workspaceId)))
  }
  return (
    <AuthScreen
      title="Create a workspace"
      description={asksForTeam ? teamCreationDescription : creationDescriptions[origin]}
    >
      <form aria-label="Create a workspace" onSubmit={create} className="flex flex-col gap-3">
        <input type="hidden" name="setupToken" value={setupToken ?? ''} />
        {asksForTeam && <input type="hidden" name="plan" value="team" />}
        <label className={labelClass}>
          Workspace name
          <input name="name" required className={fieldClass} />
        </label>
        {origin === 'free' && legalLinks && <LegalLinksAcceptance {...legalLinks} />}
        {usesOwnProvider ? (
          <>
            <p className="text-sm text-muted">
              Your organization's provider becomes the only way into this workspace. People you invite sign in through
              it at exactly the address you invite.
            </p>
            <ProviderFields
              provider={provider}
              edit={(field) => (event) => setProvider({ ...provider, [field]: event.target.value })}
              clientSecret={clientSecret}
              onClientSecretChange={setClientSecret}
              instanceApps={instanceApps}
              callbackOrigin={callbackOrigin}
              usesInstanceApp={usesInstanceApp}
              onUsesInstanceAppChange={setUsesInstanceApp}
            />
            {isInstanceAppIn(instanceApps, provider.preset, usesInstanceApp) ? (
              <ProviderSignInButton
                type="submit"
                provider={provider.preset}
                label={continueLabelOf(provider.preset)}
                className="mt-2"
                disabled={isCreating}
              />
            ) : (
              <button type="submit" className={`${buttonClass} mt-2`} disabled={isCreating}>
                Create and sign in
              </button>
            )}
            {accountProviders.length > 0 && (
              <button type="button" className={ghostButtonClass} onClick={() => setUsesOwnProvider(false)}>
                Sign in with your own account instead
              </button>
            )}
          </>
        ) : (
          <>
            <input type="hidden" name="accountProvider" />
            {accountProviders.map((kind) => (
              <ProviderSignInButton
                key={kind}
                type="submit"
                value={kind}
                provider={kind}
                label={accountProviderLabels[kind]}
                disabled={isCreating}
              />
            ))}
            {origin !== 'free' && (
              <button type="button" className={ghostButtonClass} onClick={() => setUsesOwnProvider(true)}>
                Use your organization's provider instead
              </button>
            )}
          </>
        )}
        {backToSignIn && (
          <button type="button" className={ghostButtonClass} onClick={backToSignIn}>
            {backLabel}
          </button>
        )}
      </form>
      {refusal && <p className="text-sm text-muted">{refusal}</p>}
      {openableWorkspaceId && openWorkspace && (
        <button
          type="button"
          className={buttonClass}
          disabled={isCreating}
          onClick={() => openCreatedWorkspace(openableWorkspaceId)}
        >
          Open your workspace
        </button>
      )}
    </AuthScreen>
  )
}

export const SignInScreen = ({
  isEmailFirst,
  isBeingSetUp = false,
  canCreateWorkspace,
  canCreateFreeWorkspace = false,
  startsWithFreeWorkspace = false,
  asksForTeam = false,
  signedInWorkspaceId,
  legalLinks,
  setupToken,
  accountProviders = [],
  instanceApps = [],
  callbackOrigin = location.origin,
  notice,
  signInWithEmail,
  requestEmailCode,
  signInWithEmailCode,
  signIn,
  createFirstWorkspace,
  openWorkspace,
}: {
  isEmailFirst: boolean
  isBeingSetUp?: boolean
  canCreateWorkspace: boolean
  canCreateFreeWorkspace?: boolean
  startsWithFreeWorkspace?: boolean
  asksForTeam?: boolean
  signedInWorkspaceId?: string
  legalLinks?: LegalLinks
  setupToken?: string
  accountProviders?: readonly AccountProvider[]
  instanceApps?: readonly SsoPreset[]
  callbackOrigin?: string
  notice?: string
  signInWithEmail: (email: string) => Promise<SignInOutcome>
  requestEmailCode: (email: string) => Promise<SignInOutcome>
  signInWithEmailCode: (email: string, code: string) => Promise<SignInOutcome>
  signIn: (target: { email?: string; provider?: string }) => Promise<SignInOutcome>
  createFirstWorkspace: (form: HTMLFormElement) => Promise<SignInOutcome>
  openWorkspace?: (workspaceId: string) => Promise<SignInOutcome>
}) => {
  const [isSigningIn, setIsSigningIn] = useState(false)
  const [isCreatingFreeWorkspace, setIsCreatingFreeWorkspace] = useState(
    canCreateFreeWorkspace && startsWithFreeWorkspace && !signedInWorkspaceId,
  )
  const [signsInWithoutFreeWorkspace, setSignsInWithoutFreeWorkspace] = useState(false)
  const [email, setEmail] = useState('')
  const [providers, setProviders] = useState<readonly SignInProvider[]>()
  const [refusal, setRefusal] = useState(notice)
  const [offersEmailCode, setOffersEmailCode] = useState(false)
  const [isCodeSent, setIsCodeSent] = useState(false)
  const [code, setCode] = useState('')
  const [hasNoWorkspace, setHasNoWorkspace] = useState(false)
  const showOutcome = (outcome: SignInOutcome) => {
    setIsSigningIn(false)
    setHasNoWorkspace(outcome.status === 'no_workspace')
    setRefusal(outcome.status === 'no_workspace' ? undefined : refusalOf(outcome))
  }
  const settle = (outcome: SignInOutcome) => {
    showOutcome(outcome)
    setOffersEmailCode(outcome.emailCode === true)
    if (outcome.status === 'choose_provider') setProviders(outcome.providers)
    if (outcome.status === 'not_invited' && outcome.emailCode) setProviders([])
  }
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    setIsSigningIn(true)
    settle(await outcomeOrFailureOf(() => (isEmailFirst ? signInWithEmail(email) : signIn({}))))
  }
  const useAnotherAddress = () => {
    setHasNoWorkspace(false)
    setProviders(undefined)
    setRefusal(undefined)
    setOffersEmailCode(false)
    setIsCodeSent(false)
    setCode('')
  }
  const askForCode = async () => {
    setIsSigningIn(true)
    const outcome = await outcomeOrFailureOf(() => requestEmailCode(email))
    setIsSigningIn(false)
    setRefusal(refusalOf(outcome))
    if (outcome.status === 'code_sent') {
      setIsCodeSent(true)
      setCode('')
    }
  }
  const submitCode = async (event: SubmitEvent) => {
    event.preventDefault()
    setIsSigningIn(true)
    showOutcome(await outcomeOrFailureOf(() => signInWithEmailCode(email, code)))
  }
  const signInThrough = async (provider: SignInProvider) => {
    setIsSigningIn(true)
    settle(await outcomeOrFailureOf(() => signIn({ email, provider: provider.id })))
  }
  if (isBeingSetUp && !canCreateWorkspace)
    return (
      <AuthScreen
        title="This Spyria is being set up"
        description="No workspace exists yet. The person installing it has a setup link that creates the first one."
      />
    )
  if (canCreateWorkspace)
    return (
      <FirstWorkspaceForm
        origin={isBeingSetUp ? 'setup' : 'link'}
        setupToken={setupToken}
        accountProviders={accountProviders}
        instanceApps={instanceApps}
        callbackOrigin={callbackOrigin}
        createFirstWorkspace={createFirstWorkspace}
      />
    )
  if (startsWithFreeWorkspace && !canCreateFreeWorkspace && !signsInWithoutFreeWorkspace)
    return (
      <AuthScreen
        title="This Spyria does not offer free workspaces yet"
        description="If you already have a workspace here, sign in to open it."
      >
        <button type="button" className={buttonClass} onClick={() => setSignsInWithoutFreeWorkspace(true)}>
          Sign in
        </button>
      </AuthScreen>
    )
  if (signedInWorkspaceId && openWorkspace && !isCreatingFreeWorkspace)
    return (
      <SignedInChoice
        asksForTeam={asksForTeam}
        openWorkspace={() => openWorkspace(signedInWorkspaceId)}
        createAnother={() => setIsCreatingFreeWorkspace(true)}
      />
    )
  if (isCreatingFreeWorkspace)
    return (
      <FirstWorkspaceForm
        origin="free"
        accountProviders={accountProviders}
        instanceApps={instanceApps}
        callbackOrigin={callbackOrigin}
        createFirstWorkspace={createFirstWorkspace}
        openWorkspace={openWorkspace}
        legalLinks={legalLinks}
        asksForTeam={asksForTeam}
        backToSignIn={() => setIsCreatingFreeWorkspace(false)}
        backLabel={signedInWorkspaceId || hasNoWorkspace ? 'Back' : undefined}
      />
    )
  if (hasNoWorkspace)
    return (
      <NoWorkspaceChoice
        offersFreeWorkspace={canCreateFreeWorkspace}
        createFreeWorkspace={() => setIsCreatingFreeWorkspace(true)}
        signInAgain={useAnotherAddress}
      />
    )
  return (
    <AuthScreen title="Sign in to Spyria">
      {isCodeSent ? (
        <form aria-label="Sign in with a code" onSubmit={submitCode} className="flex flex-col gap-3">
          <p className="text-sm text-muted">{email}</p>
          <p className="text-sm text-muted">{codeSentNotice}</p>
          <label className={labelClass}>
            Code
            <input
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              className={`${fieldClass} font-mono`}
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
          <button type="submit" className={`${buttonClass} mt-2`} disabled={isSigningIn}>
            Sign in
          </button>
          <button type="button" className={ghostButtonClass} disabled={isSigningIn} onClick={askForCode}>
            Send a new code
          </button>
          <button type="button" className={ghostButtonClass} onClick={useAnotherAddress}>
            Use another address
          </button>
        </form>
      ) : providers ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted">{email}</p>
          {providers.map((provider) => (
            <ProviderSignInButton
              key={provider.id}
              type="button"
              provider={provider.isWorkspaceSso ? undefined : provider.kind}
              label={labelOf(provider)}
              disabled={isSigningIn}
              onClick={() => signInThrough(provider)}
            />
          ))}
          {offersEmailCode && (
            <button
              type="button"
              className={providers.length === 0 ? buttonClass : ghostButtonClass}
              disabled={isSigningIn}
              onClick={askForCode}
            >
              Email me a code
            </button>
          )}
          <button type="button" className={ghostButtonClass} onClick={useAnotherAddress}>
            Use another address
          </button>
        </div>
      ) : (
        <form aria-label="Sign in" onSubmit={submit} className="flex flex-col gap-3">
          {isEmailFirst && (
            <label className={labelClass}>
              Email
              <input
                type="email"
                required
                autoComplete="email"
                className={fieldClass}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </label>
          )}
          <button type="submit" className={`${buttonClass} mt-2`} disabled={isSigningIn}>
            {isEmailFirst ? 'Continue' : 'Sign in'}
          </button>
          {canCreateFreeWorkspace && (
            <button type="button" className={ghostButtonClass} onClick={() => setIsCreatingFreeWorkspace(true)}>
              Create a free workspace
            </button>
          )}
        </form>
      )}
      {refusal && <p className="text-sm text-muted">{refusal}</p>}
    </AuthScreen>
  )
}
