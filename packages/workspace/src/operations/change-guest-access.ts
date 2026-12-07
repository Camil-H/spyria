import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { accessEndOf } from '../domain/invitation.ts'
import { requireActiveMember, requireExternalGuest } from '../domain/member.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { memberId: MemberId; accessDays: number | null; actorId: MemberId; now: number }

export const changeGuestAccess = ({ transactor }: Dependencies, { memberId, accessDays, actorId, now }: Input) =>
  transactor.run(async ({ memberships, workspaceEvents }) => {
    await requireWorkspacePermission(memberships, actorId, 'members.manage')
    const member = requireExternalGuest(requireActiveMember(await memberships.lock(memberId), memberId))
    const accessExpiresAt = accessEndOf(member.role, accessDays, now)
    await memberships.save({ ...member, accessExpiresAt })
    await workspaceEvents.record({ type: 'member.access_changed', actorId, payload: { memberId, accessExpiresAt } })
  })
