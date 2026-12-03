import {
  type MemberId,
  type RepositoryAccessChange,
  repositoryRestrictionsWith,
  requireWorkspacePermission,
} from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { WorkspaceRoleNotFound } from '../domain/errors.ts'
import { repositoryNameOf } from '../domain/github.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = RepositoryAccessChange & { actorId: MemberId }

export const setRepositoryAccess = (
  { transactor }: Dependencies,
  { actorId, roleId, repositories, isAllowed }: Input,
) =>
  transactor.run(async ({ memberships, workspaces, workspaceRoles, workspaceEvents }) => {
    await requireWorkspacePermission(memberships, actorId, 'github.manage')
    if (!(await workspaceRoles.get(roleId))) throw new WorkspaceRoleNotFound(roleId)
    const change = { roleId, repositories: repositories.map(repositoryNameOf), isAllowed }
    await workspaces.setRepositoryRestrictions(
      repositoryRestrictionsWith(await workspaces.lockRepositoryRestrictions(), change),
    )
    await workspaceEvents.record({ type: 'github.repository_access_changed', actorId, payload: change })
  })
