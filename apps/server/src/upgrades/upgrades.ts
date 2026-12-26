import type { Database } from '@spyria/db/postgres'
import { holdsEveryWorkspacePermission, memberActor, memberId, NotWorkspaceAdmin } from '@spyria/kernel'
import { recordWorkspaceEvent } from '../auth/sso.ts'
import { UpgradeNotStarted, UpgradeRefused, UpgradesUnavailable } from './errors.ts'
import type { ReleaseCheck } from './release-check.ts'
import type { Upgrader } from './upgrader.ts'
import { isNewerVersion, isStableVersion } from './versions.ts'

type Member = { workspaceId: string; userId: string }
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

const requireWorkspaceAdmin = async (database: Database, member: Member) => {
  if (!isWorkspaceAdmin(await workspacePermissionsOf(database, member))) throw new NotWorkspaceAdmin()
}

export const spyriaVersionOf = async ({ database, version, releaseCheck, upgrader }: Upgrades, member: Member) => {
  const permissions = await workspacePermissionsOf(database, member)
  if (permissions === null) throw new NotWorkspaceAdmin()
  if (!isWorkspaceAdmin(permissions))
    return { version, latest: null, isUpgradeAvailable: false, upgrader: null, upgrade: null }
  const latest = (await releaseCheck?.()) ?? null
  const upgrades = upgrader && (await upgrader.status().catch(() => undefined))
  return {
    version,
    latest: latest && { version: latest.version, notesUrl: latest.notesUrl },
    isUpgradeAvailable: latest !== null && isNewerVersion(latest.version, version),
    upgrader: upgrades?.isAvailable ? (upgrader?.kind ?? null) : null,
    upgrade: upgrades?.upgrade ?? null,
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
  const latest = (await releaseCheck?.()) ?? null
  if (latest?.version !== target)
    throw new UpgradeRefused(
      latest
        ? `Spyria upgrades only to its latest release, ${latest.version}`
        : 'Spyria could not check its latest release: try again later',
    )
  const notStartedYet = await upgrader.start(target).then(
    () => undefined,
    (error: unknown) => {
      if (error instanceof UpgradeNotStarted) return error
      throw error
    },
  )
  await database.$client.begin((sql) =>
    recordWorkspaceEvent(sql, member.workspaceId, 'spyria.upgrade_started', memberActor(memberId(member.userId)), {
      from: version,
      to: target,
    }),
  )
  if (notStartedYet) throw notStartedYet
}
