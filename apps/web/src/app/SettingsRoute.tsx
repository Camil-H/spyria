import { PlanAndBillingSection } from '@spyria/billing'
import { HistorySection } from '@spyria/conversation'
import type { Snapshot } from '@spyria/db'
import { useQuery, useScoped } from '@spyria/db/react'
import { isAnyRuleOn, type WorkspaceId, type WorkspacePermission } from '@spyria/kernel'
import { ChecklistBlock } from '@spyria/onboarding'
import { AiProvidersSection, WorkspaceConnectionsSection } from '@spyria/profile'
import { hostStatusOf, MemberLocalRuntimesSection, RuntimeHostsSection, runtimeHostsStatusOf } from '@spyria/runtime'
import { formatCost, LabelledSection } from '@spyria/ui'
import { AuditLogSection, countBudgetAlerts, UsageSection } from '@spyria/usage'
import {
  BrowserSection,
  DeleteWorkspaceSection,
  DevLoopSection,
  GitHubSection,
  MembersAndRolesSection,
  SetupCommandsSection,
  SignInSection,
  useIsGitHubConfigured,
  useWorkspacePermissions,
} from '@spyria/workspace'
import { type ComponentType, use } from 'react'
import { useOutletContext, useParams } from 'react-router'
import { sharedAuthMode } from './auth.ts'
import {
  CardGrid,
  CardPage,
  type CardStatus,
  countLabelOf,
  type PageCard,
  PageTitle,
  pagePaddingClass,
} from './card-pages.tsx'
import { UpgradeLinks } from './UpgradeLinks.tsx'

type SettingsCard = PageCard & {
  permissions: readonly WorkspacePermission[]
  isSoldPlansOnly?: boolean
  Page: ComponentType<{
    workspaceId: WorkspaceId
    isDexSignIn: boolean
    instanceApps: readonly ('google' | 'microsoft' | 'oidc')[]
    callbackOrigin: string
    permissions: readonly WorkspacePermission[]
    enterpriseUrl: string | undefined
  }>
}

const RuntimeSettings = ({ workspaceId }: { workspaceId: WorkspaceId }) => (
  <div className="flex flex-col gap-10">
    <RuntimeHostsSection workspaceId={workspaceId} />
    <MemberLocalRuntimesSection workspaceId={workspaceId} />
    <SetupCommandsSection workspaceId={workspaceId} />
  </div>
)

const cardSections: readonly { title: string; cards: readonly SettingsCard[] }[] = [
  {
    title: 'Organization',
    cards: [
      {
        path: 'sso',
        title: 'Single sign-on',
        description: 'Sign members in through your identity provider',
        permissions: ['sso.manage'],
        Page: SignInSection,
      },
      {
        path: 'github',
        title: 'GitHub',
        description: 'The GitHub App dev chats clone and push with',
        permissions: ['github.manage'],
        Page: GitHubSection,
      },
      {
        path: 'team',
        title: 'Members and roles',
        description: 'Members, invites and what each role allows',
        permissions: ['members.invite', 'members.manage', 'roles.manage'],
        Page: MembersAndRolesSection,
      },
      {
        path: 'billing',
        title: 'Plan and billing',
        description: 'The plan and its seats, runtime usage, and the card and invoices',
        permissions: ['billing.manage'],
        isSoldPlansOnly: true,
        Page: PlanAndBillingSection,
      },
      {
        path: 'history',
        title: 'History',
        description: 'How long chat messages are kept',
        permissions: ['history.manage'],
        Page: HistorySection,
      },
    ],
  },
  {
    title: 'Agents',
    cards: [
      {
        path: 'runtime',
        title: 'Runtimes',
        description: "Runtime hosts, members' own machines and setup commands",
        permissions: ['runtimes.manage'],
        Page: RuntimeSettings,
      },
      {
        path: 'ai-providers',
        title: 'AI providers',
        description: 'The model providers members can use',
        permissions: ['providers.manage'],
        Page: AiProvidersSection,
      },
      {
        path: 'tools',
        title: 'MCP tools',
        description: 'The tool servers members may use, and how they sign in',
        permissions: ['tools.manage'],
        Page: WorkspaceConnectionsSection,
      },
      {
        path: 'browser',
        title: 'Browser',
        description: 'What the browsers of members and agents may reach and do',
        permissions: ['tools.manage'],
        Page: BrowserSection,
      },
      {
        path: 'quality-gates',
        title: 'Quality gates',
        description: "The gates an agent's work goes through before it reaches you",
        permissions: ['github.manage'],
        Page: DevLoopSection,
      },
    ],
  },
  {
    title: 'Usage',
    cards: [
      {
        path: 'costs',
        title: 'Costs and AI budgets',
        description: 'Spend over time by member, chat and model, and the AI budget of each role',
        permissions: ['costs.view', 'budgets.manage'],
        Page: UsageSection,
      },
      {
        path: 'audit',
        title: 'Audit log',
        description: 'Who changed what in the workspace, with tool calls and publishing',
        permissions: ['audit.view'],
        Page: AuditLogSection,
      },
    ],
  },
]

const aiProvidersStatusOf = (workspace: Snapshot['workspaces'][number] | undefined) => {
  const allowList = workspace?.aiProviderAllowList ?? null
  return allowList === null ? 'Every provider allowed' : countLabelOf(allowList.length, 'allowed provider')
}

const runtimeStatusOf = (hosts: readonly Snapshot['runtimeHosts'][number][]): CardStatus =>
  runtimeHostsStatusOf(hosts.map((host) => ({ status: hostStatusOf(host), protocolVersion: host.protocolVersion })))

const cardStatusesOf =
  (workspaceId: WorkspaceId, isDexSignIn: boolean) =>
  (snapshot: Snapshot): Readonly<Record<string, CardStatus>> => {
    const inWorkspace = <Row extends { workspaceId: WorkspaceId }>(rows: readonly Row[]) =>
      rows.filter((row) => row.workspaceId === workspaceId)
    const workspace = snapshot.workspaces.find(({ id }) => id === workspaceId)
    const memberCount = inWorkspace(snapshot.memberships).filter((membership) => membership.removedAt === null).length
    const inviteCount = inWorkspace(snapshot.invitations).length
    const customRoleCount = [...inWorkspace(snapshot.workspaceRoles), ...inWorkspace(snapshot.chatRoles)].filter(
      (role) => !role.builtIn,
    ).length
    const month = new Date().toISOString().slice(0, 7)
    const monthCostMicros = inWorkspace(snapshot.usageEntries)
      .filter((entry) => entry.month === month)
      .reduce((sum, entry) => sum + entry.costMicros, 0)
    return {
      ...(isDexSignIn && { sso: "Signs in with this deployment's Dex" }),
      team: [
        countLabelOf(memberCount, 'member'),
        inviteCount > 0 && countLabelOf(inviteCount, 'pending invite'),
        customRoleCount > 0 && countLabelOf(customRoleCount, 'custom role'),
      ]
        .filter(Boolean)
        .join(' · '),
      runtime: runtimeStatusOf(inWorkspace(snapshot.runtimeHosts).filter((host) => host.ownerId === null)),
      tools: countLabelOf(inWorkspace(snapshot.workspaceConnections).length, 'server'),
      'ai-providers': aiProvidersStatusOf(workspace),
      browser:
        workspace?.browser.forAgents || workspace?.browser.forMembers
          ? { label: 'On', tone: 'ok' }
          : { label: 'Off', tone: 'off' },
      'quality-gates': isAnyRuleOn(workspace?.devLoop ?? null)
        ? { label: 'On', tone: 'ok' }
        : { label: 'Off', tone: 'off' },
      costs: `${formatCost(monthCostMicros)} this month`,
    }
  }

const SettingsRoute = () => {
  const workspaceId = useOutletContext<WorkspaceId>()
  const permissions = useWorkspacePermissions(workspaceId)
  const authMode = use(sharedAuthMode())
  const isDexSignIn = authMode.authMode === 'dex'
  const { card } = useParams()
  const syncedStatuses = useQuery(cardStatusesOf, workspaceId, isDexSignIn)
  const statuses = useIsGitHubConfigured(workspaceId, card === undefined)
    ? { ...syncedStatuses, github: { label: 'GitHub App connected', tone: 'ok' as const } }
    : syncedStatuses
  const month = new Date().toISOString().slice(0, 7)
  const isMonthUsageComplete = useScoped(workspaceId, 'monthUsage', { month })?.isComplete === true
  const budgetAlertCount = useQuery(countBudgetAlerts, workspaceId, new Date().toISOString().slice(0, 10))
  const isAllowed = (settingsCard: SettingsCard) =>
    (!settingsCard.isSoldPlansOnly || authMode.billing === 'stripe') &&
    settingsCard.permissions.some((permission) => permissions.includes(permission))
  const allowedSections = cardSections
    .map((section) => ({ ...section, cards: section.cards.filter(isAllowed) }))
    .filter((section) => section.cards.length > 0)
  const openCard = cardSections.flatMap(({ cards }) => cards).find(({ path }) => path === card)
  const settingsPath = `/w/${workspaceId}/settings`
  if (openCard && !isAllowed(openCard))
    return <p className="p-6 text-muted">Your workspace role does not give access to this page</p>
  if (openCard)
    return (
      <CardPage backPath={settingsPath} backLabel="Back to Workspace settings" card={openCard}>
        <UpgradeLinks workspaceId={workspaceId} permissions={permissions} enterpriseUrl={authMode.enterpriseUrl}>
          <openCard.Page
            workspaceId={workspaceId}
            isDexSignIn={isDexSignIn}
            instanceApps={authMode.instanceApps}
            callbackOrigin={authMode.callbackOrigin}
            permissions={permissions}
            enterpriseUrl={authMode.enterpriseUrl}
          />
        </UpgradeLinks>
      </CardPage>
    )
  return (
    <div className={`flex flex-col gap-8 ${pagePaddingClass}`}>
      <PageTitle title="Workspace settings" />
      <ChecklistBlock workspaceId={workspaceId} scope="workspace" />
      {allowedSections.length > 0 ? (
        allowedSections.map(({ title, cards }) => (
          <LabelledSection key={title} title={title}>
            <CardGrid
              basePath={settingsPath}
              cards={cards}
              statusOf={(path) => (path !== 'costs' || isMonthUsageComplete ? statuses[path] : undefined)}
              badgeOf={(path) =>
                path === 'costs' &&
                budgetAlertCount > 0 && (
                  <span className="rounded-full bg-removed px-2 py-0.5 text-xs font-medium">
                    {countLabelOf(budgetAlertCount, 'budget alert')}
                  </span>
                )
              }
            />
          </LabelledSection>
        ))
      ) : (
        <p className="text-muted">You have no workspace settings to manage</p>
      )}
      <DeleteWorkspaceSection workspaceId={workspaceId} />
    </div>
  )
}

export default SettingsRoute
