import { approvalChoicesOf, type ConnectionTool, type ToolApproval, type ToolApprovalPreference } from '@spyria/kernel'
import { InvalidConnection } from './errors.ts'
import type { WorkspaceConnection } from './workspace-connection.ts'

export type ApprovalChange = { tool: string | null; approval: ToolApproval | null }

export const preferenceWith = (
  connection: WorkspaceConnection,
  preference: ToolApprovalPreference | undefined,
  { tool, approval }: ApprovalChange,
): ToolApprovalPreference => {
  if (approval !== null && !approvalChoicesOf(connection).includes(approval))
    throw new InvalidConnection(`${connection.name} takes no such approval`)
  if (tool !== null && !connection.tools.some(({ name }) => name === tool))
    throw new InvalidConnection(`${connection.name} has no tool ${tool}`)
  const current = preference ?? { connectionId: connection.id, serverApproval: null, toolApprovals: {} }
  if (tool === null) return { ...current, serverApproval: approval }
  const { [tool]: _replaced, ...otherTools } = current.toolApprovals
  return { ...current, toolApprovals: approval === null ? otherTools : { ...otherTools, [tool]: approval } }
}

export const toolKinds = ['Read', 'Write', 'Destructive'] as const
export type ToolKind = (typeof toolKinds)[number]

export const toolKindOf = (tool: ConnectionTool): ToolKind =>
  tool.destructive ? 'Destructive' : tool.readOnly ? 'Read' : 'Write'

export const approvalChangesOf = (
  tools: readonly ConnectionTool[],
  choice: ToolApproval,
  {
    ownApprovalOf,
    defaultApprovalOf,
  }: {
    ownApprovalOf: (tool: ConnectionTool) => ToolApproval | null
    defaultApprovalOf: (tool: ConnectionTool) => ToolApproval
  },
): ApprovalChange[] =>
  tools
    .map((tool) => ({ tool, approval: choice === defaultApprovalOf(tool) ? null : choice }))
    .filter(({ tool, approval }) => approval !== ownApprovalOf(tool))
    .map(({ tool, approval }) => ({ tool: tool.name, approval }))

export const customApproval = 'custom'
export type KindApproval = ToolApproval | typeof customApproval

export const kindApprovalOf = (
  tools: readonly ConnectionTool[],
  approvalOf: (tool: ConnectionTool) => ToolApproval,
): KindApproval => {
  const [first, ...others] = tools.map(approvalOf)
  const isUniform = first !== undefined && first !== 'guest' && others.every((approval) => approval === first)
  return isUniform ? first : customApproval
}
