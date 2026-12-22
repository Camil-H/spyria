import { planLimitsIn, type Snapshot } from '@spyria/db'
import { useQuery } from '@spyria/db/react'
import {
  canGrantWorkspaceRole,
  isExternalGuestRole,
  memberRoleId,
  type PlanLimits,
  type WorkspaceId,
  type WorkspaceRole,
} from '@spyria/kernel'
import { useSession } from '@spyria/session'
import {
  AddButton,
  buttonClass,
  cardClass,
  Dialog,
  dangerButtonClass,
  ErrorMessage,
  fieldClass,
  LabelledSection,
  labelClass,
  PlanFeatureNotice,
  RowMenu,
  rowClass,
  rowHeaderClass,
  rowListClass,
  smallGhostButtonClass,
  useGuardedAction,
  useNotifiedRun,
} from '@spyria/ui'
import { TriangleAlert } from 'lucide-react'
import { type SubmitEvent, useEffect, useState } from 'react'
import type { SsoPreset } from '../domain/sso.ts'
import { listInvitations, listMembers, type WorkspaceMember } from '../queries/list-members.ts'
import { listWorkspaceRoles } from '../queries/list-roles.ts'
import { useWorkspaceCommands } from './providers.tsx'
import { useWorkspacePermissions } from './useWorkspacePermissions.ts'

const dayMilliseconds = 24 * 60 * 60 * 1000
const memberLimitLabelOf = (members: number | null) => `More than ${members} members, pending invites included:`

const expiryLabelOf = (expiresAt: number) => {
  const days = Math.ceil((expiresAt - Date.now()) / dayMilliseconds)
  if (days <= 0) return 'Expired'
  return days === 1 ? 'Expires in 1 day' : `Expires in ${days} days`
}

const accessEndLabelOf = (accessExpiresAt: number | null) => {
  if (accessExpiresAt === null) return 'Access never ends'
  const days = Math.ceil((accessExpiresAt - Date.now()) / dayMilliseconds)
  if (days <= 0) return 'Access ended'
  return days === 1 ? 'Access ends in 1 day' : `Access ends in ${days} days`
}

const neverEnds = 'never'
const accessChoices = [
  { label: '30 days', days: 30 },
  { label: '90 days', days: 90 },
  { label: '1 year', days: 365 },
  { label: 'Never', days: null },
] as const
const defaultAccessDays = 90

const AccessEndFields = ({
  accessDays,
  isDisabled,
  onChange,
}: {
  accessDays: number | null
  isDisabled?: boolean
  onChange: (accessDays: number | null) => void
}) => (
  <>
    <label className={labelClass}>
      Access ends after
      <select
        className={`${fieldClass} w-full`}
        value={accessDays ?? neverEnds}
        disabled={isDisabled}
        onChange={(event) => onChange(event.target.value === neverEnds ? null : Number(event.target.value))}
      >
        {accessChoices.map(({ label, days }) => (
          <option key={label} value={days ?? neverEnds}>
            {label}
          </option>
        ))}
      </select>
    </label>
    {accessDays === null && (
      <p className="flex items-start gap-1.5 text-xs text-muted">
        <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
        Their access never ends on its own: they keep it until someone removes them.
      </p>
    )}
  </>
)

const RoleSelect = ({
  label,
  role,
  roles,
  isDisabled,
  onChange,
}: {
  label: string
  role: string
  roles: readonly WorkspaceRole[]
  isDisabled?: boolean
  onChange: (role: string) => void
}) => (
  <select
    aria-label={label}
    className={`${fieldClass} w-full`}
    value={role}
    disabled={isDisabled}
    onChange={(event) => onChange(event.target.value)}
  >
    {roles.map((option) => (
      <option key={option.id} value={option.id}>
        {option.name}
      </option>
    ))}
  </select>
)

const InviteDialog = ({
  workspaceId,
  roles,
  planLimits,
  isAtMemberLimit,
  onClose,
}: {
  workspaceId: WorkspaceId
  roles: readonly WorkspaceRole[]
  planLimits: PlanLimits
  isAtMemberLimit: boolean
  onClose: () => void
}) => {
  const commands = useWorkspaceCommands()
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<string>(memberRoleId)
  const [accessDays, setAccessDays] = useState<number | null>(defaultAccessDays)
  const isGuestInvite = isExternalGuestRole(role)
  const isRoleOffPlan = isGuestInvite ? !planLimits.externalGuests : isAtMemberLimit
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  const [signInPreset, setSignInPreset] = useState<SsoPreset | null>(null)
  useEffect(() => {
    commands.readSignInPreset({ workspaceId }).then(setSignInPreset, () => setSignInPreset(null))
  }, [commands, workspaceId])
  const [addsPaidSeat, setAddsPaidSeat] = useState(false)
  useEffect(() => {
    commands.readSeatNotice({ workspaceId }).then(
      (notice) => setAddsPaidSeat(notice.addsPaidSeat),
      () => setAddsPaidSeat(false),
    )
  }, [commands, workspaceId])
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    const isInvited = await run(
      () =>
        commands.inviteMember({
          workspaceId,
          email,
          role,
          accessDays: isExternalGuestRole(role) ? accessDays : null,
        }),
      `${email} is invited and gets in the next time they sign in`,
    )
    if (isInvited) onClose()
  }
  return (
    <Dialog label="Invite member" onClose={onClose}>
      <form aria-label="Invite member" onSubmit={submit} className="flex flex-col gap-3">
        <label className={labelClass}>
          Email
          <input
            type="email"
            data-initial-focus
            className={fieldClass}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <div className={labelClass}>
          <span aria-hidden>Role</span>
          <RoleSelect label="Role" role={role} roles={roles} onChange={setRole} />
        </div>
        {isExternalGuestRole(role) && (
          <>
            <p className="text-xs text-muted">
              An external guest reaches only the chats they are added to, and sees only the people in them.
            </p>
            <AccessEndFields accessDays={accessDays} onChange={setAccessDays} />
          </>
        )}
        <p className="text-xs text-muted">
          {signInPreset === 'microsoft'
            ? 'No email is sent: they get in the next time they sign in with Microsoft. Enter their Microsoft sign-in name, which can differ from their email address.'
            : 'No email is sent: they get in the next time they sign in with this address.'}
        </p>
        {addsPaidSeat && (
          <p className="text-xs text-muted">
            When they join, this adds a paid seat to the Team plan, charged from the start of that day.
          </p>
        )}
        {isRoleOffPlan && (
          <PlanFeatureNotice
            plan="team"
            limit={isGuestInvite ? 'External guests:' : memberLimitLabelOf(planLimits.members)}
          />
        )}
        <ErrorMessage message={errorMessage} />
        <button type="submit" className={buttonClass} disabled={isPending || isRoleOffPlan || email.trim() === ''}>
          Invite
        </button>
      </form>
    </Dialog>
  )
}

const GuestAccessDialog = ({
  workspaceId,
  guest,
  onClose,
}: {
  workspaceId: WorkspaceId
  guest: WorkspaceMember
  onClose: () => void
}) => {
  const commands = useWorkspaceCommands()
  const [accessDays, setAccessDays] = useState<number | null>(defaultAccessDays)
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    const isChanged = await run(
      () => commands.changeGuestAccess({ workspaceId, memberId: guest.id, accessDays }),
      accessDays === null ? `${guest.name}'s access never ends` : `${guest.name}'s access ends in ${accessDays} days`,
    )
    if (isChanged) onClose()
  }
  return (
    <Dialog label="Change when access ends" subject={guest.name} onClose={onClose}>
      <form aria-label="Change when access ends" onSubmit={submit} className="flex flex-col gap-3">
        <p className="text-sm text-muted">{accessEndLabelOf(guest.accessExpiresAt)}. The new end counts from today.</p>
        <AccessEndFields accessDays={accessDays} isDisabled={isPending} onChange={setAccessDays} />
        <ErrorMessage message={errorMessage} />
        <button type="submit" className={buttonClass} disabled={isPending}>
          Save
        </button>
      </form>
    </Dialog>
  )
}

const PendingInvites = ({
  workspaceId,
  invitations,
  roleNameOf,
}: {
  workspaceId: WorkspaceId
  invitations: Snapshot['invitations']
  roleNameOf: (roleId: string) => string
}) => {
  const commands = useWorkspaceCommands()
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  return (
    <LabelledSection title={`Pending invites · ${invitations.length}`} Heading="h3" titleClass="text-sm font-medium">
      <ul aria-label="Pending invites" className={rowListClass}>
        {invitations.map((invitation) => (
          <li key={invitation.id} className={rowClass}>
            <span className="min-w-0 flex-1 truncate font-medium max-md:basis-full">{invitation.email}</span>
            <span className="text-muted md:w-32">{roleNameOf(invitation.role)}</span>
            <span className="text-muted max-md:flex-1 md:w-32">{expiryLabelOf(invitation.expiresAt)}</span>
            <button
              type="button"
              aria-label={`Revoke the invite of ${invitation.email}`}
              className={smallGhostButtonClass}
              disabled={isPending}
              onClick={() =>
                run(
                  () => commands.revokeInvite({ workspaceId, invitationId: invitation.id }),
                  `Invite of ${invitation.email} revoked`,
                )
              }
            >
              Revoke
            </button>
          </li>
        ))}
      </ul>
      <ErrorMessage message={errorMessage} />
    </LabelledSection>
  )
}

export const MembersSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useWorkspaceCommands()
  const { memberId: viewerId } = useSession()
  const members = useQuery(listMembers, workspaceId)
  const invitations = useQuery(listInvitations, workspaceId)
  const roles = useQuery(listWorkspaceRoles, workspaceId)
  const planLimits = useQuery(planLimitsIn, workspaceId)
  const insidersTaken =
    members.filter((member) => !isExternalGuestRole(member.role)).length +
    invitations.filter((invitation) => !isExternalGuestRole(invitation.role) && invitation.expiresAt > Date.now())
      .length
  const isAtMemberLimit = planLimits.members !== null && insidersTaken >= planLimits.members
  const isInviteOffPlan = isAtMemberLimit && !planLimits.externalGuests
  const permissions = useWorkspacePermissions(workspaceId)
  const grantableRoles = roles.filter((role) => canGrantWorkspaceRole(permissions, role))
  const roleNameOf = (roleId: string) => roles.find((role) => role.id === roleId)?.name ?? roleId
  const canManage = (member: WorkspaceMember) =>
    member.id !== viewerId &&
    permissions.includes('members.manage') &&
    grantableRoles.some((role) => role.id === member.role)
  const grantableMemberRoles = grantableRoles.filter((role) => !isExternalGuestRole(role.id))
  const [isInviting, setIsInviting] = useState(false)
  const [removing, setRemoving] = useState<WorkspaceMember | null>(null)
  const [signingOut, setSigningOut] = useState<WorkspaceMember | null>(null)
  const [changingAccess, setChangingAccess] = useState<WorkspaceMember | null>(null)
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  const remove = async (member: WorkspaceMember) => {
    const isRemoved = await run(
      () => commands.removeMember({ workspaceId, memberId: member.id }),
      `${member.name} removed from the workspace`,
    )
    if (isRemoved) setRemoving(null)
  }
  const signOutEverywhere = async (member: WorkspaceMember) => {
    const isSignedOut = await run(
      () => commands.endMemberSessions({ workspaceId, memberId: member.id }),
      `${member.name} is signed out everywhere`,
    )
    if (isSignedOut) setSigningOut(null)
  }
  return (
    <section aria-label="Members" className="flex max-w-3xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">Everyone in this workspace and the role each one holds</p>
        {permissions.includes('members.invite') && (
          <AddButton label="Invite member" isDisabled={isInviteOffPlan} onClick={() => setIsInviting(true)} />
        )}
      </div>
      {permissions.includes('members.invite') && isInviteOffPlan && (
        <PlanFeatureNotice plan="team" limit={memberLimitLabelOf(planLimits.members)} />
      )}
      <div className={`${cardClass} divide-y divide-line`}>
        <div aria-hidden className={`${rowHeaderClass} max-md:hidden`}>
          <span className="flex-1">Name</span>
          <span className="w-44">Role</span>
          <span className="w-8" />
        </div>
        <ul aria-label="Members" className="flex flex-col divide-y divide-line">
          {members.map((member) => (
            <li key={member.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium">
                  {member.name}
                  {member.id === viewerId && <span className="font-normal text-muted"> (you)</span>}
                </span>
                <span className="truncate text-muted">{member.email}</span>
                {isExternalGuestRole(member.role) && (
                  <span className="truncate text-xs text-muted">{accessEndLabelOf(member.accessExpiresAt)}</span>
                )}
              </span>
              <span className="max-md:order-last max-md:basis-full md:w-44">
                {canManage(member) && !isExternalGuestRole(member.role) ? (
                  <RoleSelect
                    label={`Role of ${member.name}`}
                    role={member.role}
                    roles={grantableMemberRoles}
                    isDisabled={isPending}
                    onChange={(role) =>
                      run(
                        () => commands.changeMemberRole({ workspaceId, memberId: member.id, role }),
                        `${member.name} is now ${roleNameOf(role)}`,
                      )
                    }
                  />
                ) : (
                  <span className="text-muted">{roleNameOf(member.role)}</span>
                )}
              </span>
              <span className="w-8">
                {canManage(member) && (
                  <RowMenu
                    label={`Actions for ${member.name}`}
                    items={[
                      ...(isExternalGuestRole(member.role)
                        ? [{ label: 'Change when access ends', onSelect: () => setChangingAccess(member) }]
                        : []),
                      { label: 'Sign out everywhere', onSelect: () => setSigningOut(member) },
                      { label: 'Remove from workspace', onSelect: () => setRemoving(member) },
                    ]}
                  />
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {!removing && !signingOut && <ErrorMessage message={errorMessage} />}
      {changingAccess && (
        <GuestAccessDialog workspaceId={workspaceId} guest={changingAccess} onClose={() => setChangingAccess(null)} />
      )}
      {invitations.length > 0 && (
        <PendingInvites workspaceId={workspaceId} invitations={invitations} roleNameOf={roleNameOf} />
      )}
      {isInviting && (
        <InviteDialog
          workspaceId={workspaceId}
          roles={grantableRoles}
          planLimits={planLimits}
          isAtMemberLimit={isAtMemberLimit}
          onClose={() => setIsInviting(false)}
        />
      )}
      {removing && (
        <Dialog label="Remove member" subject={removing.name} onClose={() => setRemoving(null)}>
          <p className="text-sm text-muted">
            They lose access at once. The AI chats they own freeze until someone who manages members transfers them.
          </p>
          <ErrorMessage message={errorMessage} />
          <button type="button" className={dangerButtonClass} disabled={isPending} onClick={() => remove(removing)}>
            Remove
          </button>
        </Dialog>
      )}
      {signingOut && (
        <Dialog label="Sign out everywhere" subject={signingOut.name} onClose={() => setSigningOut(null)}>
          <p className="text-sm text-muted">
            They are signed out of this workspace on every device and their open agent views close. They stay a member
            and can sign in again.
          </p>
          <ErrorMessage message={errorMessage} />
          <button
            type="button"
            className={buttonClass}
            disabled={isPending}
            onClick={() => signOutEverywhere(signingOut)}
          >
            Sign out everywhere
          </button>
        </Dialog>
      )}
    </section>
  )
}
