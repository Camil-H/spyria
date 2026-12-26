import type { Database } from '@spyria/db/postgres'
import { holdsEveryWorkspacePermission, memberActor, memberId, NotWorkspaceAdmin } from '@spyria/kernel'
import { recordWorkspaceEvent } from '../auth/sso.ts'
import { UpgradeRefused, UpgradesUnavailable } from './errors.ts'
import type { ReleaseCheck } from './release-check.ts'
import {
  isHandOverOver,
  latestUpgradeRequestOf,
  notTakenMessage,
  queueUpgradeRequest,
  tryLockUpgradeRequests,
  type UpgradeRequest,
} from './upgrade-requests.ts'
import type { Upgrader, UpgradeStatus } from './upgrader.ts'
import { isNewerVersion, isStableVersion } from './versions.ts'

type Member = { workspaceId: string; userId: string }

const releaseCheckOffMessage =
  'This Spyria does not check for new releases, so it upgrades only with spyria upgrade, or spyria setup --cloud, on the machine that installed it'
type Upgrades = { database: Database; version: string; releaseCheck?: ReleaseCheck; upgrader?: Upgrader }

const workspacePermissionsOf = async (database: Database, { workspaceId, userId }: Member) => {
  const granted = await database.$client<{ permission: string | null }[]>`
    select granted.permission from memberships member
    left join workspace_role_permissions granted on granted.workspace_id = member.workspace_id
      and granted.role_id = member.role
    where member.workspace_id = ${workspaceId} and member.user_id = ${userId} and member.removed_at is null`
  return granted.length === 0 ? null : granted.flatMap(({ permission }) => (permission ? [permission] : []))
}

const isWorkspaceAdmin = (permissions: readonly string[] | null) =>
  permissions !== null && holdsEveryWorkspacePermission(permissions)

const upgradeRunningMessage = 'An upgrade of Spyria is already running'

const upgradeShownOf = (
  request: UpgradeRequest | undefined,
  version: string,
  reported: UpgradeStatus | null | undefined,
  now = Date.now(),
): UpgradeStatus | null => {
  if (!request || !isNewerVersion(request.version, version) || reported?.state === 'running') return reported ?? null
  const requested = { from: request.fromVersion, to: request.version, at: request.requestedAt }
  if (request.outcome === 'queued' && !isHandOverOver(request, now)) return { state: 'running', ...requested }
  if (request.outcome === 'queued') return { state: 'failed', ...requested, message: notTakenMessage }
  if (request.outcome === 'refused') return { state: 'failed', ...requested, message: request.refusal ?? '' }
  return reported ?? null
}

const requireWorkspaceAdmin = async (database: Database, member: Member) => {
  if (!isWorkspaceAdmin(await workspacePermissionsOf(database, member))) throw new NotWorkspaceAdmin()
}

export const spyriaVersionOf = async ({ database, version, releaseCheck, upgrader }: Upgrades, member: Member) => {
  const permissions = await workspacePermissionsOf(database, member)
  if (permissions === null) throw new NotWorkspaceAdmin()
  if (!isWorkspaceAdmin(permissions))
    return { version, latest: null, isUpgradeAvailable: false, upgrader: null, upgrade: null }
  const request = await latestUpgradeRequestOf(database.$client)
  const [latest, upgrades] = await Promise.all([
    releaseCheck ? releaseCheck() : null,
    upgrader?.status(request).catch(() => undefined),
  ])
  return {
    version,
    latest,
    isUpgradeAvailable: latest !== null && isNewerVersion(latest.version, version),
    upgrader: upgrades?.isAvailable ? (upgrader?.kind ?? null) : null,
    upgrade: upgradeShownOf(request, version, upgrades?.upgrade),
  }
}

export const upgradeSpyria = async (
  { database, version, releaseCheck, upgrader }: Upgrades,
  member: Member,
  body: unknown,
) => {
  await requireWorkspaceAdmin(database, member)
  if (!upgrader) throw new UpgradesUnavailable()
  const target = String((body as { version?: unknown } | null)?.version ?? '')
  if (!isStableVersion(target) || !isNewerVersion(target, version))
    throw new UpgradeRefused(`Spyria runs ${version}: it upgrades only to a newer release`)
  if (!releaseCheck) throw new UpgradeRefused(releaseCheckOffMessage)
  const request = await latestUpgradeRequestOf(database.$client)
  const [latest, status] = await Promise.all([
    releaseCheck({ fresh: true }),
    upgrader.status(request).then(
      (answer) => ({ answer }),
      (error: unknown) => ({ error }),
    ),
  ])
  if (latest?.version !== target)
    throw new UpgradeRefused(
      latest
        ? `Spyria upgrades only to its latest release, ${latest.version}`
        : 'Spyria could not check its latest release: try again later',
    )
  if ('error' in status) throw status.error
  if (!status.answer.isAvailable) throw new UpgradesUnavailable()
  if (upgradeShownOf(request, version, status.answer.upgrade)?.state === 'running')
    throw new UpgradeRefused(upgradeRunningMessage)
  await database.$client.begin(async (sql) => {
    if (!(await tryLockUpgradeRequests(sql))) throw new UpgradeRefused(upgradeRunningMessage)
    if ((await latestUpgradeRequestOf(sql))?.id !== request?.id) throw new UpgradeRefused(upgradeRunningMessage)
    await queueUpgradeRequest(sql, { workspaceId: member.workspaceId, version: target, fromVersion: version })
    await recordWorkspaceEvent(
      sql,
      member.workspaceId,
      'spyria.upgrade_started',
      memberActor(memberId(member.userId)),
      {
        from: version,
        to: target,
      },
    )
  })
}
