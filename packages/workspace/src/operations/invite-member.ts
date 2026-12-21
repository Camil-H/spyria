import { isExternalGuestRole, type MemberId, requireWorkspacePermission, type WorkspaceId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { domainOfEmail, requireInvitable } from '../domain/domain-claim.ts'
import { AlreadyMember, InviteAlreadyPending } from '../domain/errors.ts'
import { accessEndOf, Email, isPending, newInvitation } from '../domain/invitation.ts'
import { isActive } from '../domain/member.ts'
import { requireRoomToInvite } from '../domain/plan-limits.ts'
import { requireGrantableRole } from '../domain/role.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = {
  workspaceId: WorkspaceId
  id: string
  email: string
  role: string
  accessDays?: number | null
  actorId: MemberId
  now: number
  externalGuestsCanSignIn?: boolean
}

export const inviteMember = (
  { transactor }: Dependencies,
  { email: text, role, accessDays = null, actorId, now, externalGuestsCanSignIn, ...input }: Input,
) =>
  transactor.run(async ({ memberships, workspaceRoles, invitations, workspaceEvents, domainClaims, planLimits }) => {
    const actorPermissions = await requireWorkspacePermission(memberships, actorId, 'members.invite')
    requireGrantableRole(actorPermissions, await workspaceRoles.lock(role), role)
    const email = Email(text)
    if (isActive(await memberships.findByEmail(email))) throw new AlreadyMember(email)
    requireInvitable(
      input.workspaceId,
      { email, role },
      await domainClaims.of(domainOfEmail(email)),
      externalGuestsCanSignIn,
    )
    const accessExpiresAt = accessEndOf(role, accessDays, now)
    const open = await invitations.lockOpen(email)
    if (open && isPending(open, now)) throw new InviteAlreadyPending(email)
    await requireRoomToInvite(
      await planLimits.lock(),
      role,
      async () => (await memberships.countActiveInsiders()) + (await invitations.countPendingInsiders(now)),
    )
    if (open) await invitations.save({ ...open, revokedAt: now })
    await invitations.add(newInvitation({ ...input, email, role, invitedBy: actorId, accessExpiresAt }, now))
    await workspaceEvents.record({
      type: 'member.invited',
      actorId,
      payload: { invitationId: input.id, email, role, ...(isExternalGuestRole(role) && { accessExpiresAt }) },
    })
  })
