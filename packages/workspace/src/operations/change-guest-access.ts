import { hasAccessAt, type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { accessEndOf } from '../domain/invitation.ts'
import { requireActiveMember, requireExternalGuest } from '../domain/member.ts'
import { requireGuestsOnPlan } from '../domain/plan-limits.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { memberId: MemberId; accessDays: number | null; actorId: MemberId; now: number }

export const changeGuestAccess = ({ transactor }: Dependencies, { memberId, accessDays, actorId, now }: Input) =>
  transactor.run(async ({ memberships, workspaceEvents, planLimits }) => {
    await requireWorkspacePermission(memberships, actorId, 'members.manage')
    const member = requireExternalGuest(requireActiveMember(await memberships.lock(memberId), memberId))
    const accessExpiresAt = accessEndOf(member.role, accessDays, now)
    const isRestored = !hasAccessAt(member, now) && hasAccessAt({ accessExpiresAt }, now)
    if (isRestored) requireGuestsOnPlan(await planLimits.lock())
    await memberships.save({ ...member, accessExpiresAt })
    if (isRestored) await planLimits.takeSeat({ memberId, purchasedBy: actorId })
    await workspaceEvents.record({ type: 'member.access_changed', actorId, payload: { memberId, accessExpiresAt } })
  })
