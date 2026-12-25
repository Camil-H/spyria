import { planLimitsIn } from '@spyria/db'
import { useQuery } from '@spyria/db/react'
import { builtInFeatures, builtInTools, type WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import {
  AddButton,
  AllCheckbox,
  buttonClass,
  CopyButton,
  cardClass,
  Dialog,
  dangerButtonClass,
  ErrorMessage,
  fieldClass,
  focusRing,
  ghostButtonClass,
  LabelledSection,
  labelClass,
  overlineClass,
  PlanFeatureNotice,
  RoleHeading,
  RowMenu,
  rowClass,
  SegmentedChoice,
  ServiceIcon,
  StatusBadge,
  smallButtonClass,
  useGuardedAction,
} from '@spyria/ui'
import { ChevronRight } from 'lucide-react'
import { type ReactNode, type SubmitEvent, useState } from 'react'
import { Link } from 'react-router'
import { OAuthClientRequired } from '../domain/errors.ts'
import { connectionStatuses } from '../domain/tool-connection.ts'
import { type OAuthClient, toolConsentCallbackPath } from '../domain/tool-server-sign-in.ts'
import { type ConnectionInput, type ConnectionSignIn, connectionSignIns } from '../domain/workspace-connection.ts'
import { getToolConnections } from '../queries/get-tool-connections.ts'
import { getWorkspacePermissions } from '../queries/get-workspace-permissions.ts'
import {
  type ListedWorkspaceConnection,
  listGitHubToolAccess,
  listToolRoles,
  listWorkspaceConnections,
} from '../queries/list-workspace-connections.ts'
import { useProfileCommands } from './providers.tsx'
import { ServerAccessGrid } from './ServerAccessGrid.tsx'
import { SignInWindowNotice, useSignInWindowWatch } from './SignInWindowNotice.tsx'
import { ToolList, toolCountsOf } from './ToolList.tsx'
import { ToolTable } from './ToolTable.tsx'

type Editing = Pick<ListedWorkspaceConnection, 'name' | 'url' | 'headerName' | 'signIn'>

const signInLabels: Record<ConnectionSignIn, string> = {
  member: 'Each member signs in',
  shared: 'One shared login',
}

const organizationAppGuideUrl =
  'https://github.com/Camil-H/spyria/blob/main/docs/features/agents.md#servers-that-need-your-organizations-app'
const clientAnswers = ['yes', 'no'] as const
type ClientAnswer = (typeof clientAnswers)[number]
const clientAnswerLabels: Record<ClientAnswer, string> = { yes: 'Yes, I have them', no: 'No' }
const emptyClient: OAuthClient = { clientId: '', clientSecret: '' }

const OrganizationClientFields = ({
  provider,
  answer,
  onAnswer,
  client,
  onClientChange,
}: {
  provider: string
  answer: ClientAnswer | null
  onAnswer: (answer: ClientAnswer) => void
  client: OAuthClient
  onClientChange: (client: OAuthClient) => void
}) => {
  const question = `Do you have the client ID and secret of your organization's OAuth app for ${provider}?`
  const redirectUri = `${location.origin}${toolConsentCallbackPath}`
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium">{question}</p>
      <SegmentedChoice
        label={question}
        name="organization-client"
        options={clientAnswers}
        labels={clientAnswerLabels}
        value={answer}
        onChange={onAnswer}
      />
      {answer === 'yes' && (
        <>
          <label className={labelClass}>
            Client ID
            <input
              className={fieldClass}
              autoComplete="off"
              value={client.clientId}
              onChange={(event) => onClientChange({ ...client, clientId: event.target.value })}
            />
          </label>
          <label className={labelClass}>
            Client secret
            <input
              type="password"
              autoComplete="off"
              className={fieldClass}
              value={client.clientSecret}
              onChange={(event) => onClientChange({ ...client, clientSecret: event.target.value })}
            />
          </label>
        </>
      )}
      {answer === 'no' && (
        <div className="flex flex-col gap-1 text-sm">
          <p>Ask your {provider} admin to create the app. Its redirect URI is:</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-xs break-all">{redirectUri}</code>
            <CopyButton text={redirectUri} label="Copy the redirect URI" className={ghostButtonClass} />
          </div>
          <a
            href={organizationAppGuideUrl}
            target="_blank"
            rel="noreferrer"
            className={`self-start text-link underline ${focusRing}`}
          >
            How to create it
          </a>
        </div>
      )}
    </div>
  )
}

const ConnectionForm = ({
  label,
  connection,
  clientProvider,
  isPending,
  onSubmit,
}: {
  label: string
  connection?: Editing
  clientProvider?: string | null
  isPending: boolean
  onSubmit: (input: ConnectionInput) => Promise<boolean>
}) => {
  const [name, setName] = useState(connection?.name ?? '')
  const [url, setUrl] = useState(connection?.url ?? '')
  const [signIn, setSignIn] = useState<ConnectionSignIn>(connection?.signIn ?? connectionSignIns.member)
  const [headerName, setHeaderName] = useState(connection?.headerName ?? '')
  const [headerValue, setHeaderValue] = useState('')
  const [clientAnswer, setClientAnswer] = useState<ClientAnswer | null>(null)
  const [client, setClient] = useState(emptyClient)
  const isShared = signIn === connectionSignIns.shared
  const asksForClient = Boolean(clientProvider) && !isShared
  const isClientMissing =
    asksForClient && (clientAnswer !== 'yes' || !client.clientId.trim() || !client.clientSecret.trim())
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    const isHeaderRemoved = connection?.headerName && headerName.trim() === ''
    const secretHeader =
      isShared && headerValue ? { name: headerName.trim(), value: headerValue } : isHeaderRemoved ? null : undefined
    const oauthClient = asksForClient ? client : undefined
    if ((await onSubmit({ name, url, signIn, secretHeader, oauthClient })) && !connection) {
      setName('')
      setUrl('')
      setHeaderName('')
    }
    setHeaderValue('')
    setClient(emptyClient)
  }
  return (
    <form aria-label={label} onSubmit={submit} className="flex flex-col gap-3">
      <label className={labelClass}>
        Name
        <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className={labelClass}>
        Address
        <input
          type="url"
          className={fieldClass}
          placeholder="https://tools.example.com/mcp"
          disabled={connection?.signIn === connectionSignIns.member}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
      </label>
      {!connection && (
        <fieldset className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <legend className={labelClass}>Sign-in</legend>
          {Object.values(connectionSignIns).map((mode) => (
            <label key={mode} className="flex items-center gap-1.5">
              <input type="radio" name="sign-in" checked={signIn === mode} onChange={() => setSignIn(mode)} />
              {signInLabels[mode]}
            </label>
          ))}
          <p className="basis-full text-xs text-muted">
            {isShared
              ? 'Every member uses the login you enter here: only for servers without their own sign-in, such as API-key or internal servers.'
              : 'A sign-in window opens: you sign in once so Spyria can list the tools. Then you and each member connect your own account to use it in chats.'}
          </p>
        </fieldset>
      )}
      {isShared && (
        <>
          <label className={labelClass}>
            Secret header
            <input
              className={fieldClass}
              placeholder="x-api-key"
              value={headerName}
              onChange={(event) => setHeaderName(event.target.value)}
            />
          </label>
          <label className={labelClass}>
            Secret value
            <input
              type="password"
              autoComplete="off"
              className={fieldClass}
              placeholder={connection?.headerName ? 'Set (leave blank to keep)' : ''}
              value={headerValue}
              onChange={(event) => setHeaderValue(event.target.value)}
            />
          </label>
        </>
      )}
      {asksForClient && clientProvider && (
        <OrganizationClientFields
          provider={clientProvider}
          answer={clientAnswer}
          onAnswer={setClientAnswer}
          client={client}
          onClientChange={setClient}
        />
      )}
      {connection && (
        <p className="text-xs text-muted">
          {isShared
            ? 'A new address registers the server again in the gateway: enter the secret value again.'
            : 'Members sign in at this address: remove the server and add it again to change it.'}
        </p>
      )}
      <button
        type="submit"
        className={buttonClass}
        disabled={isPending || name.trim() === '' || url.trim() === '' || isClientMissing}
      >
        {connection ? 'Save' : isShared ? 'Add server' : 'Sign in and add server'}
      </button>
    </form>
  )
}

const signInSummaryOf = ({ signIn, headerName }: Editing) =>
  signIn === connectionSignIns.member
    ? signInLabels.member
    : `${signInLabels.shared}${headerName ? `, ${headerName}: set` : ''}`

type Target = { workspaceId: WorkspaceId; connectionId: string }

const ToolMarkings = ({
  target,
  connection,
  onSaved,
  onCancel,
}: {
  target: Target
  connection: ListedWorkspaceConnection
  onSaved?: () => void
  onCancel?: () => void
}) => {
  const commands = useProfileCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const [readOnlyByTool, setReadOnlyByTool] = useState(
    () => new Map(connection.tools.map((tool) => [tool.name, tool.readOnly])),
  )
  const marked = connection.tools.map((tool) => ({ ...tool, readOnly: readOnlyByTool.get(tool.name) ?? tool.readOnly }))
  const mark = (tool: string, readOnly: boolean) => setReadOnlyByTool((current) => new Map(current).set(tool, readOnly))
  const save = async () => {
    const markings = marked.map(({ name, readOnly }) => ({ name, readOnly }))
    if (await run(() => commands.reviewConnectionTools({ ...target, markings }))) onSaved?.()
  }
  return (
    <section aria-label={`Read and write of ${connection.name}`} className="flex flex-col gap-2">
      <p className="text-muted">
        {connection.isReviewed
          ? 'Correct what each tool does: Read levels give only the tools marked read.'
          : 'Check what each tool does, as servers can mark it wrongly. Members get this server once you confirm.'}
      </p>
      <ToolList
        label={`${connection.name} tools`}
        tools={marked}
        controlOf={(tool) => (
          <select
            aria-label={`What ${tool.name} does`}
            className={fieldClass}
            value={tool.readOnly ? 'read' : 'write'}
            onChange={(event) => mark(tool.name, event.target.value === 'read')}
          >
            <option value="read">Only reads</option>
            <option value="write">Writes</option>
          </select>
        )}
      />
      <span className="flex gap-2">
        <button type="button" className={buttonClass} disabled={isPending} onClick={save}>
          {connection.isReviewed ? 'Save' : 'Confirm'}
        </button>
        {onCancel && (
          <button type="button" className={ghostButtonClass} onClick={onCancel}>
            Cancel
          </button>
        )}
      </span>
      <ErrorMessage message={errorMessage} />
    </section>
  )
}

const serverCardClass = `${cardClass} flex flex-col text-sm`
const serverBodyClass = 'flex flex-col gap-4 px-4 py-3'

const ServerCard = ({
  name,
  url,
  status,
  summary,
  needsAttention = false,
  actions,
  dialogs,
  footer,
  children,
}: {
  name: string
  url?: string
  status: ReactNode
  summary: string
  needsAttention?: boolean
  actions?: ReactNode
  dialogs?: ReactNode
  footer?: ReactNode
  children: ReactNode
}) => {
  const [isOpen, setIsOpen] = useState(needsAttention)
  const [neededAttention, setNeededAttention] = useState(needsAttention)
  if (needsAttention !== neededAttention) {
    setNeededAttention(needsAttention)
    if (needsAttention) setIsOpen(true)
  }
  return (
    <li aria-label={name} className={serverCardClass}>
      <div className={`${rowClass} gap-2 ${isOpen ? 'border-b border-line' : ''}`}>
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setIsOpen(!isOpen)}
          className={`flex min-w-0 flex-1 items-center gap-3 rounded-md text-left ${focusRing} aria-expanded:[&>svg:first-child]:rotate-90`}
        >
          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted transition-transform" />
          <ServiceIcon name={name} url={url} />
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0.5">
            <span className="font-medium">{name}</span>
            {status}
            <span className="min-w-0 truncate text-muted max-md:basis-full md:flex-1" title={summary}>
              {summary}
            </span>
          </span>
        </button>
        {actions}
      </div>
      {isOpen && <div className={serverBodyClass}>{children}</div>}
      {footer}
      {dialogs}
    </li>
  )
}

const connectionStatusOf = (connection: ListedWorkspaceConnection) => {
  if (connection.setupId !== null) return <StatusBadge tone="attention">Waiting for the sign-in</StatusBadge>
  return (
    <StatusBadge tone={connection.isReviewed ? 'ok' : 'attention'}>
      {connection.isReviewed ? toolCountsOf(connection.tools) : `To review · ${toolCountsOf(connection.tools)}`}
    </StatusBadge>
  )
}

const OwnAccountPrompt = ({ workspaceId, connectionId }: { workspaceId: WorkspaceId; connectionId: string }) => {
  const commands = useProfileCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const { isWindowOutOfSight, watching } = useSignInWindowWatch()
  const own = useQuery(getToolConnections, workspaceId, useSession().memberId).find(({ id }) => id === connectionId)
  if (!own || own.signIn !== connectionSignIns.member || own.status === connectionStatuses.connected) return null
  const connectVerb = own.status ? 'Reconnect' : 'Connect'
  const connect = () => run(() => watching((watch) => commands.connectTool({ workspaceId, tool: own.name, ...watch })))
  return (
    <section aria-label={`Your ${own.name} account`} className="flex flex-col gap-2 border-t border-line px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-muted">
          {own.status
            ? `Connect your ${own.name} account again to use it in your chats.`
            : `${own.name} is ready for your workspace. Connect your own account to use it in your chats.`}
        </p>
        <button
          type="button"
          aria-label={`${connectVerb} your ${own.name} account`}
          className={smallButtonClass}
          disabled={isPending && !isWindowOutOfSight}
          onClick={connect}
        >
          {connectVerb}
        </button>
      </div>
      <SignInWindowNotice isWindowOutOfSight={isWindowOutOfSight} />
      <ErrorMessage message={errorMessage} />
    </section>
  )
}

const ConnectionCard = ({
  workspaceId,
  connection,
}: {
  workspaceId: WorkspaceId
  connection: ListedWorkspaceConnection
}) => {
  const commands = useProfileCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const [isEditing, setIsEditing] = useState(false)
  const [isRemoving, setIsRemoving] = useState(false)
  const [isCorrecting, setIsCorrecting] = useState(false)
  const target = { workspaceId, connectionId: connection.id }
  return (
    <ServerCard
      name={connection.name}
      url={connection.url}
      status={connectionStatusOf(connection)}
      summary={`${signInSummaryOf(connection)} · ${connection.url}`}
      needsAttention={!connection.isReviewed || connection.setupId !== null || isCorrecting}
      footer={<OwnAccountPrompt workspaceId={workspaceId} connectionId={connection.id} />}
      actions={
        <RowMenu
          label={`Actions for ${connection.name}`}
          items={[
            { label: 'Edit', onSelect: () => setIsEditing(true) },
            ...(connection.isReviewed && connection.setupId === null
              ? [{ label: 'Correct read and write', onSelect: () => setIsCorrecting(true) }]
              : []),
            { label: 'Remove', onSelect: () => setIsRemoving(true) },
          ]}
        />
      }
      dialogs={
        <>
          {isEditing && (
            <Dialog label={`Edit ${connection.name}`} isWide onClose={() => setIsEditing(false)}>
              <ConnectionForm
                label={`Edit ${connection.name}`}
                connection={connection}
                isPending={isPending}
                onSubmit={async (input) => {
                  const isSaved = await run(() => commands.editWorkspaceConnection({ ...target, ...input }))
                  if (isSaved) setIsEditing(false)
                  return isSaved
                }}
              />
              <ErrorMessage message={errorMessage} />
            </Dialog>
          )}
          {isRemoving && (
            <Dialog label="Remove server" subject={connection.name} onClose={() => setIsRemoving(false)}>
              <p className="text-sm text-muted">Agents lose its tools at once, in every chat of this workspace.</p>
              <ErrorMessage message={errorMessage} />
              <button
                type="button"
                className={dangerButtonClass}
                disabled={isPending}
                onClick={() => run(() => commands.removeWorkspaceConnection(target))}
              >
                Remove
              </button>
            </Dialog>
          )}
        </>
      }
    >
      {connection.setupId !== null ? (
        <p className="text-muted">
          Waiting for the sign-in that lists its tools. If that window was closed, remove this server and add it again.
        </p>
      ) : (
        <>
          {(!connection.isReviewed || isCorrecting) && (
            <ToolMarkings
              target={target}
              connection={connection}
              onSaved={() => setIsCorrecting(false)}
              onCancel={connection.isReviewed ? () => setIsCorrecting(false) : undefined}
            />
          )}
          {connection.isReviewed && <ServerAccessGrid target={target} connection={connection} />}
        </>
      )}
      {!isRemoving && !isEditing && <ErrorMessage message={errorMessage} />}
    </ServerCard>
  )
}

const useMayManageGitHub = (workspaceId: WorkspaceId) =>
  useQuery(getWorkspacePermissions, workspaceId, useSession().memberId).includes('github.manage')

const SettingsCardLink = ({ to, isAllowed, children }: { to: string; isAllowed: boolean; children: ReactNode }) =>
  isAllowed ? (
    <Link to={to} className="text-ink underline">
      {children}
    </Link>
  ) : (
    <span className="text-muted">{children}</span>
  )

const featureSettingOf = (workspaceId: WorkspaceId, feature: string | null, mayManageGitHub: boolean) => {
  if (feature === builtInFeatures.qualityGates)
    return (
      <span className="text-xs">
        <SettingsCardLink to={`/w/${workspaceId}/settings/quality-gates`} isAllowed={mayManageGitHub}>
          Set in Quality gates
        </SettingsCardLink>
      </span>
    )
  if (feature === builtInFeatures.browser)
    return (
      <span className="text-xs">
        <SettingsCardLink to={`/w/${workspaceId}/settings/browser`} isAllowed>
          Set in Browser
        </SettingsCardLink>
      </span>
    )
  return null
}

const BuiltInToolsCard = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const mayManageGitHub = useMayManageGitHub(workspaceId)
  const roles = useQuery(listToolRoles, workspaceId)
  return (
    <ServerCard
      name="Spyria"
      status={<StatusBadge tone="ok">{toolCountsOf(builtInTools)}</StatusBadge>}
      summary="Built in · every role has them"
    >
      <section aria-label="Access to Spyria" className="flex flex-col gap-3">
        <h4 className={overlineClass}>Access by role</h4>
        <ToolTable
          serverName="Spyria"
          tools={builtInTools}
          detailOf={(tool) => featureSettingOf(workspaceId, tool.feature, mayManageGitHub)}
          columns={roles.map((role) => ({
            key: role.id,
            heading: (shownTools, kind) => (
              <RoleHeading name={role.name}>
                <AllCheckbox
                  label={`All ${kind.toLowerCase()} tools shown for ${role.name}, always given`}
                  allowedCount={shownTools.length}
                  count={shownTools.length}
                  disabled
                />
              </RoleHeading>
            ),
            cell: (tool) => (
              <input type="checkbox" aria-label={`${tool.name} for ${role.name}, always given`} checked disabled />
            ),
          }))}
        />
      </section>
    </ServerCard>
  )
}

const GitHubServerCard = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const github = useQuery(listGitHubToolAccess, workspaceId)
  const mayManageGitHub = useMayManageGitHub(workspaceId)
  return (
    <ServerCard
      name={github.name}
      status={<StatusBadge tone="ok">{toolCountsOf(github.tools)}</StatusBadge>}
      summary={`Built in · ${signInLabels.member}`}
      actions={
        <SettingsCardLink to={`/w/${workspaceId}/settings/github`} isAllowed={mayManageGitHub}>
          Set up in GitHub
        </SettingsCardLink>
      }
    >
      <ServerAccessGrid target={{ workspaceId, connectionId: github.id }} connection={github} />
    </ServerCard>
  )
}

const AddServerDialog = ({ workspaceId, onClose }: { workspaceId: WorkspaceId; onClose: () => void }) => {
  const commands = useProfileCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const [clientProvider, setClientProvider] = useState<string | null>(null)
  const { isWindowOutOfSight, watching } = useSignInWindowWatch()
  const add = async (input: ConnectionInput) => {
    try {
      await watching((watch) => commands.addWorkspaceConnection({ workspaceId, ...input, ...watch }))
      return true
    } catch (error) {
      if (!(error instanceof OAuthClientRequired)) throw error
      setClientProvider(error.provider)
      return false
    }
  }
  return (
    <Dialog label="Add server" isWide onClose={onClose}>
      <ConnectionForm
        label="Add server"
        clientProvider={clientProvider}
        isPending={isPending && !isWindowOutOfSight}
        onSubmit={async (input) => {
          let isAdded = false
          await run(async () => {
            isAdded = await add(input)
          })
          if (isAdded) onClose()
          return isAdded
        }}
      />
      {isPending && !isWindowOutOfSight && <p className="text-sm text-muted">Listing the server's tools…</p>}
      <SignInWindowNotice isWindowOutOfSight={isWindowOutOfSight} />
      <ErrorMessage message={errorMessage} />
    </Dialog>
  )
}

export const WorkspaceConnectionsSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const connections = useQuery(listWorkspaceConnections, workspaceId)
  const [isAdding, setIsAdding] = useState(false)
  const { toolServers } = useQuery(planLimitsIn, workspaceId)
  const isAtServerLimit = toolServers !== null && connections.length >= toolServers
  return (
    <LabelledSection title="Servers">
      <div className="-mt-2 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">The tool servers agents may call, and what each role may use</p>
        <AddButton label="Add server" isDisabled={isAtServerLimit} onClick={() => setIsAdding(true)} />
      </div>
      {isAtServerLimit && <PlanFeatureNotice plan="team" limit={`More than ${toolServers} tool servers:`} />}
      <ul aria-label="Servers" className="flex flex-col gap-3">
        <BuiltInToolsCard workspaceId={workspaceId} />
        <GitHubServerCard workspaceId={workspaceId} />
        {connections.map((connection) => (
          <ConnectionCard key={connection.id} workspaceId={workspaceId} connection={connection} />
        ))}
      </ul>
      {isAdding && <AddServerDialog workspaceId={workspaceId} onClose={() => setIsAdding(false)} />}
    </LabelledSection>
  )
}
