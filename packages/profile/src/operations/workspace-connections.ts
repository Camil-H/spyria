import { githubConnectionId, githubServerName, log, requirePermissionIn, type WorkspaceId } from '@spyria/kernel'
import type { ToolGateway, WorkspaceConnectionRepository } from '../contracts/repositories.ts'
import type { ProfileTransactor, UnitOfWork } from '../contracts/transactor.ts'
import {
  ConnectionSetupFailed,
  ConnectionSignInFailed,
  ConnectionSignInRefused,
  ConnectionUnreachable,
  DuplicateConnectionName,
  InvalidConnection,
  OAuthClientRequired,
  SecretRequired,
  SignInNotFinished,
  SignInNotStarted,
} from '../domain/errors.ts'
import { type OAuthClient, organizationClientNeedOf, type SignInMetadata } from '../domain/tool-server-sign-in.ts'
import {
  type AccessInput,
  accessOf,
  type ConnectionInput,
  connectionInputOf,
  connectionSignIns,
  editedInputOf,
  gatewayNameOf,
  githubConnectionIn,
  markedToolsOf,
  relistedToolsOf,
  requireListedTools,
  requireRoomForToolServer,
  type SecretHeader,
  type ToolMarking,
} from '../domain/workspace-connection.ts'
import { grantWorkspaceTools, releaseLostSignIns } from './grant-tools.ts'

type Dependencies = { transactor: ProfileTransactor; gateway: ToolGateway }
type InWorkspace = { workspaceId: WorkspaceId }
type ConnectionTarget = InWorkspace & { connectionId: string }

const asConnectionManager = <Result>({ transactor }: Dependencies, work: (unitOfWork: UnitOfWork) => Promise<Result>) =>
  transactor.run(async (unitOfWork) => {
    requirePermissionIn(await unitOfWork.members.permissions(), 'tools.manage')
    return work(unitOfWork)
  })

export const accessibleConnectionOf = async (
  workspaceConnections: WorkspaceConnectionRepository,
  workspaceId: WorkspaceId,
  connectionId: string,
) =>
  connectionId === githubConnectionId
    ? githubConnectionIn(workspaceId)
    : requireListedTools(await workspaceConnections.get(workspaceId, connectionId))

const requireFreeName = async (
  workspaceConnections: WorkspaceConnectionRepository,
  workspaceId: WorkspaceId,
  name: string,
) => {
  if (await workspaceConnections.findByName(workspaceId, name)) throw new DuplicateConnectionName(name)
}

const requireRoomInCatalogue = async (
  { workspaceConnections, planLimits }: UnitOfWork,
  workspaceId: WorkspaceId,
  name: string,
) => {
  await requireFreeName(workspaceConnections, workspaceId, name)
  requireRoomForToolServer(await planLimits.lock(), (await workspaceConnections.list(workspaceId)).length)
}

const registeredTools = async (
  gateway: ToolGateway,
  server: { name: string; url: string; secretHeader?: SecretHeader | null },
) => {
  const tools = await gateway.addToolServer(server)
  if (tools.length > 0) return tools
  await gateway.removeToolServer(server.name)
  throw new ConnectionUnreachable(server.url)
}

const spyriaClientOf = (gateway: ToolGateway, metadata: SignInMetadata, workspaceId: WorkspaceId) =>
  gateway.registerSignInClient(metadata).catch((error: unknown) => {
    log.warn({
      event: 'connection.client_registration_failed',
      body: 'The provider did not register Spyria, so the gateway registers itself instead',
      attributes: { 'workspace.id': workspaceId },
      error,
    })
    return undefined
  })

const memberSignInOf = async (
  gateway: ToolGateway,
  server: { name: string; gatewayName: string; url: string; workspaceId: WorkspaceId; oauthClient?: OAuthClient },
) => {
  const metadata = await gateway.signInMetadataOf(server.url)
  const need = metadata && organizationClientNeedOf(metadata)
  if (need && !server.oauthClient) throw new OAuthClientRequired(need.provider)
  const oauthClient = server.oauthClient
    ? { ...server.oauthClient, scopes: need?.scopes ?? [] }
    : metadata && (await spyriaClientOf(gateway, metadata, server.workspaceId))
  return gateway
    .startMemberToolServer({ name: server.gatewayName, url: server.url, oauthClient })
    .catch(async (error: unknown) => {
      log.warn({
        event: 'connection.sign_in_refused',
        body: "The gateway refused to start a tool server's member sign-in",
        attributes: { 'workspace.id': server.workspaceId },
        error,
      })
      await gateway.removeToolServer(server.gatewayName)
      throw new ConnectionSignInRefused(server.name, error instanceof SignInNotStarted ? error.message : '')
    })
}

export const addWorkspaceConnection = async (dependencies: Dependencies, input: InWorkspace & ConnectionInput) => {
  const { workspaceId } = input
  const { name, url, signIn, secretHeader, oauthClient } = connectionInputOf(input)
  const { gateway } = dependencies
  await asConnectionManager(dependencies, (unitOfWork) => requireRoomInCatalogue(unitOfWork, workspaceId, name))
  const gatewayName = gatewayNameOf(name)
  const setup =
    signIn === connectionSignIns.member
      ? await memberSignInOf(gateway, { name, gatewayName, url, workspaceId, oauthClient })
      : undefined
  const tools = setup ? [] : await registeredTools(gateway, { name: gatewayName, url, secretHeader })
  const connection = {
    workspaceId,
    id: crypto.randomUUID(),
    name,
    gatewayName,
    url,
    signIn,
    setupId: setup?.setupId ?? null,
    headerName: secretHeader?.name ?? null,
    tools,
    isReviewed: false,
  }
  try {
    await asConnectionManager(dependencies, async (unitOfWork) => {
      const { workspaceConnections, workspaceEvents } = unitOfWork
      await requireRoomInCatalogue(unitOfWork, workspaceId, name)
      await workspaceConnections.add(connection)
      await workspaceEvents.record({
        workspaceId,
        type: 'connection.added',
        payload: {
          connectionId: connection.id,
          name,
          url,
          signIn,
          hasSecret: Boolean(secretHeader),
          ...(oauthClient && { hasOrganizationClient: true }),
        },
      })
    })
  } catch (error) {
    await gateway.removeToolServer(gatewayName)
    throw error
  }
  return setup ? { connectionId: connection.id, authorizeUrl: setup.authorizeUrl } : { connectionId: connection.id }
}

export const finishWorkspaceConnection = async (dependencies: Dependencies, input: ConnectionTarget) => {
  const { workspaceId, connectionId } = input
  const connection = await asConnectionManager(dependencies, ({ workspaceConnections }) =>
    workspaceConnections.get(workspaceId, connectionId),
  )
  if (connection.setupId === null) return
  const tools = await dependencies.gateway
    .finishMemberToolServer(connection.gatewayName, connection.setupId)
    .catch(async (error: unknown) => {
      log.warn({
        event: 'connection.sign_in_failed',
        body: "The gateway refused to finish a tool server's member sign-in",
        attributes: { 'workspace.id': workspaceId },
        error,
      })
      await removeWorkspaceConnection(dependencies, input)
      throw error instanceof SignInNotFinished ? new ConnectionSignInFailed(connection.name, error.message) : error
    })
  if (tools.length === 0) {
    await removeWorkspaceConnection(dependencies, input)
    throw new ConnectionSetupFailed(connection.name)
  }
  await asConnectionManager(dependencies, ({ workspaceConnections }) =>
    workspaceConnections.save({ ...connection, setupId: null, tools, isReviewed: false }),
  )
}

export const editWorkspaceConnection = async (
  dependencies: Dependencies,
  input: ConnectionTarget & Omit<ConnectionInput, 'signIn'>,
) => {
  const { workspaceId, connectionId } = input
  const { gateway } = dependencies
  const previous = await asConnectionManager(dependencies, async ({ workspaceConnections }) => {
    const found = await workspaceConnections.get(workspaceId, connectionId)
    if (input.name.trim() !== found.name) await requireFreeName(workspaceConnections, workspaceId, input.name.trim())
    return found
  })
  const { name, url, secretHeader } = editedInputOf(previous, input)
  const isUrlChanged = url !== previous.url
  if (isUrlChanged && previous.headerName && secretHeader === undefined) throw new SecretRequired(previous.headerName)
  const gatewayName = isUrlChanged ? gatewayNameOf(name) : previous.gatewayName
  const tools = isUrlChanged
    ? relistedToolsOf(previous, await registeredTools(gateway, { name: gatewayName, url, secretHeader }))
    : previous.tools
  if (!isUrlChanged && secretHeader !== undefined) await gateway.replaceToolServerHeader(gatewayName, secretHeader)
  const connection = {
    ...previous,
    name,
    url,
    gatewayName,
    tools,
    headerName: secretHeader === undefined ? previous.headerName : (secretHeader?.name ?? null),
  }
  await asConnectionManager(dependencies, async ({ workspaceConnections, workspaceEvents }) => {
    await workspaceConnections.save(connection)
    await workspaceEvents.record({
      workspaceId,
      type: 'connection.updated',
      payload: { connectionId, name, url, isSecretReplaced: secretHeader !== undefined },
    })
  })
  if (!isUrlChanged) return
  await gateway.removeToolServer(previous.gatewayName)
  await grantWorkspaceTools(dependencies, workspaceId)
}

export const removeWorkspaceConnection = async (dependencies: Dependencies, input: ConnectionTarget) => {
  const { workspaceId, connectionId } = input
  const connection = await asConnectionManager(dependencies, ({ workspaceConnections }) =>
    workspaceConnections.get(workspaceId, connectionId),
  )
  await dependencies.gateway.removeToolServer(connection.gatewayName)
  await asConnectionManager(dependencies, async ({ workspaceConnections, workspaceEvents }) => {
    await workspaceConnections.remove(workspaceId, connectionId)
    await workspaceEvents.record({
      workspaceId,
      type: 'connection.removed',
      payload: { connectionId, name: connection.name },
    })
  })
}

export const reviewConnectionTools = async (
  dependencies: Dependencies,
  input: ConnectionTarget & { markings: ToolMarking[] },
) => {
  const { workspaceId, connectionId } = input
  await asConnectionManager(dependencies, async ({ workspaceConnections, workspaceEvents }) => {
    const connection = requireListedTools(await workspaceConnections.get(workspaceId, connectionId))
    const tools = markedToolsOf(connection, input.markings)
    await workspaceConnections.save({ ...connection, tools, isReviewed: true })
    await workspaceEvents.record({
      workspaceId,
      type: 'connection.reviewed',
      payload: { connectionId, readTools: tools.filter((tool) => tool.readOnly).map(({ name }) => name) },
    })
  })
  await grantWorkspaceTools(dependencies, workspaceId)
  await releaseLostSignIns(dependencies, workspaceId, { connectionId })
}

export const setConnectionAccess = async (dependencies: Dependencies, input: ConnectionTarget & AccessInput) => {
  const { workspaceId, connectionId, roleId } = input
  await asConnectionManager(dependencies, async ({ members, workspaceConnections, workspaceEvents }) => {
    if (!(await members.roleIds(workspaceId)).includes(roleId))
      throw new InvalidConnection(`The workspace has no role ${roleId}`)
    const connection = await accessibleConnectionOf(workspaceConnections, workspaceId, connectionId)
    const previous = (await workspaceConnections.accessOf(workspaceId)).find(
      (row) => row.connectionId === connectionId && row.roleId === roleId,
    )
    const access = accessOf(connection, input, previous)

    await workspaceConnections.setAccess(workspaceId, connectionId, roleId, access)
    await workspaceEvents.record({
      workspaceId,
      type: 'connection.access_changed',
      payload: {
        connectionId,
        ...(connectionId === githubConnectionId && { name: githubServerName }),
        roleId,
        level: access?.level ?? null,
        toolChanges: access?.toolChanges ?? {},
      },
    })
  })
  if (connectionId === githubConnectionId) return
  await grantWorkspaceTools(dependencies, workspaceId)
  await releaseLostSignIns(dependencies, workspaceId, { connectionId })
}
