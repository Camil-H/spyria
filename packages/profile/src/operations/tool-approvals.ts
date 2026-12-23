import { toolApprovals as approvals, githubConnectionId, toolNamePartsOf } from '@spyria/kernel'
import type { ProfileTransactor } from '../contracts/transactor.ts'
import { type ApprovalChange, preferenceWith } from '../domain/tool-approval.ts'
import { accessibleConnectionOf } from './workspace-connections.ts'

type Dependencies = { transactor: ProfileTransactor }

export const setToolApproval = ({ transactor }: Dependencies, input: ApprovalChange & { connectionId: string }) =>
  transactor.run(async ({ workspaceConnections, toolApprovals }) => {
    const connection = await accessibleConnectionOf(
      workspaceConnections,
      transactor.member.workspaceId,
      input.connectionId,
    )
    await toolApprovals.save(preferenceWith(connection, await toolApprovals.get(connection.id), input))
  })

export const alwaysAllowGitHubTool = (dependencies: Dependencies, { tool }: { tool: string }) =>
  setToolApproval(dependencies, { connectionId: githubConnectionId, tool, approval: approvals.never })

export const alwaysAllowCatalogueTool = ({ transactor }: Dependencies, { toolName }: { toolName: string }) =>
  transactor.run(async ({ workspaceConnections, toolApprovals }) => {
    const { server, tool } = toolNamePartsOf(toolName)
    const connection = await workspaceConnections.findByGatewayName(transactor.member.workspaceId, server)
    if (!connection) return
    const change = { tool, approval: approvals.never }
    await toolApprovals.save(preferenceWith(connection, await toolApprovals.get(connection.id), change))
  })
