import {
  accessLevels,
  type ConnectionTool,
  isAllowedAtLevel,
  ownValueOf,
  type ToolServerAccess,
  type WorkspaceId,
} from '@spyria/kernel'
import { AllCheckbox, ErrorMessage, overlineClass, RoleHeading, useGuardedAction } from '@spyria/ui'
import type { ServerAccessList } from '../queries/list-workspace-connections.ts'
import { useProfileCommands } from './providers.tsx'
import { type TableTool, ToolTable } from './ToolTable.tsx'

type Target = { workspaceId: WorkspaceId; connectionId: string }
type Role = ServerAccessList['roles'][number]

const levelOf = (access: ToolServerAccess | undefined) => access?.level ?? accessLevels.none

const isAllowedFor = (role: Role, tool: ConnectionTool) =>
  ownValueOf(role.access?.toolChanges ?? {}, tool.name) ?? isAllowedAtLevel(levelOf(role.access), tool)

export const ServerAccessGrid = ({ target, connection }: { target: Target; connection: ServerAccessList }) => {
  const commands = useProfileCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const setAllowed = (role: Role, tools: readonly ConnectionTool[], isAllowed: boolean) =>
    run(() =>
      commands.setConnectionAccess({
        ...target,
        roleId: role.id,
        level: levelOf(role.access),
        toolChanges: Object.fromEntries(tools.map((tool) => [tool.name, isAllowed])),
      }),
    )
  return (
    <section aria-label={`Access to ${connection.name}`} className="flex flex-col gap-3">
      <h4 className={overlineClass}>Access by role</h4>
      <ToolTable<TableTool>
        serverName={connection.name}
        tools={connection.tools}
        columns={connection.roles.map((role) => ({
          key: role.id,
          heading: (shownTools, kind) => (
            <RoleHeading name={role.name}>
              <AllCheckbox
                label={`All ${kind.toLowerCase()} tools shown for ${role.name}`}
                allowedCount={shownTools.filter((tool) => isAllowedFor(role, tool)).length}
                count={shownTools.length}
                disabled={isPending}
                onChange={(isAllowed) => setAllowed(role, shownTools, isAllowed)}
              />
            </RoleHeading>
          ),
          cell: (tool) => (
            <input
              type="checkbox"
              aria-label={`${tool.name} for ${role.name}`}
              disabled={isPending}
              checked={isAllowedFor(role, tool)}
              onChange={() => setAllowed(role, [tool], !isAllowedFor(role, tool))}
            />
          ),
        }))}
      />
      <ErrorMessage message={errorMessage} />
    </section>
  )
}
