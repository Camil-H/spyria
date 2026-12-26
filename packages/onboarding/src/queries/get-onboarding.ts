import { type Snapshot, workspacePermissionsIn } from '@spyria/db'
import type { MemberId, WorkspaceId } from '@spyria/kernel'
import {
  claimedRuntimeHostStatuses,
  type OnboardingFacts,
  onboardingTasksIn,
  tasksToRecordOf,
  taskViewsOf,
} from '../domain/tasks.ts'

export const getOnboarding = (workspaceId: WorkspaceId, memberId: MemberId) => (snapshot: Snapshot) => {
  const inWorkspace = <Row extends { workspaceId: WorkspaceId }>(rows: readonly Row[]) =>
    rows.filter((row) => row.workspaceId === workspaceId)
  const own = <Row extends { workspaceId: WorkspaceId; memberId: MemberId }>(rows: readonly Row[]) =>
    inWorkspace(rows).filter((row) => row.memberId === memberId)
  const memberships = inWorkspace(snapshot.memberships).filter((membership) => membership.removedAt === null)
  const facts: OnboardingFacts = {
    hasGitHubApp: inWorkspace(snapshot.githubApps).length > 0,
    hasClaimedRuntimeHost: inWorkspace(snapshot.runtimeHosts).some(
      (host) => host.ownerId === null && claimedRuntimeHostStatuses.includes(host.status as never),
    ),
    hasInvitedSomeone:
      inWorkspace(snapshot.invitations).length > 0 ||
      memberships.some((membership) => membership.memberId !== memberId),
    hasAiKey: own(snapshot.llmCredentials).length > 0,
    hasGitHubAccount: own(snapshot.githubConnections).length > 0,
    hasProfilePicture: memberships.some((membership) => membership.memberId === memberId && membership.avatar !== null),
  }
  const memberRows = own(snapshot.memberOnboarding)
  const records = {
    completed: onboardingTasksIn([
      ...inWorkspace(snapshot.workspaceOnboarding),
      ...memberRows.filter((row) => row.isCompleted),
    ]),
    skipped: onboardingTasksIn(memberRows.filter((row) => row.isSkipped)),
  }
  const permissions = workspacePermissionsIn(snapshot, workspaceId, memberId)
  return {
    tasks: taskViewsOf(facts, records, permissions),
    tasksToRecord: tasksToRecordOf(facts, records, permissions),
  }
}
