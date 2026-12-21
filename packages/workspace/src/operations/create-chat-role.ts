import { type MemberId, requireWorkspacePermission } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { requireCustomRolesOnPlan } from '../domain/plan-limits.ts'
import { customChatRoleOf, requireUniqueRoleName } from '../domain/role.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { id: string; name: string; permissions: readonly string[]; actorId: MemberId }

export const createChatRole = ({ transactor }: Dependencies, { actorId, ...input }: Input) =>
  transactor.run(async ({ memberships, chatRoles, workspaceEvents, planLimits }) => {
    await requireWorkspacePermission(memberships, actorId, 'roles.manage')
    requireCustomRolesOnPlan(await planLimits.lock())
    const role = customChatRoleOf(input)
    requireUniqueRoleName(role, await chatRoles.list())
    await chatRoles.add(role)
    await workspaceEvents.record({
      type: 'role.created',
      actorId,
      payload: { roleId: role.id, name: role.name, permissions: role.permissions },
    })
  })
