import { refusalOf, type WorkspaceId } from '@spyria/kernel'
import { OAuthClientRequired } from '../domain/errors.ts'
import type { SignInWindowWatch } from '../domain/sign-in-window.ts'
import {
  type AccessInput,
  type ConnectionInput,
  connectionSignIns,
  type ToolMarking,
} from '../domain/workspace-connection.ts'
import { toolConsentChannel } from './http-tool-connections.ts'
import { signInThroughWindow } from './sign-in-window.ts'

export const workspaceConnectionsPath = '/api/workspace-connections'

type PostAsMember = (workspaceId: WorkspaceId, path: string, body?: string) => Promise<Response>
type Target = { workspaceId: WorkspaceId; connectionId: string }
type Added = { connectionId: string; authorizeUrl?: string }
type Started = Required<Added>

export const createHttpWorkspaceConnections = (postAsMember: PostAsMember) => {
  const post = async (workspaceId: WorkspaceId, path: string, body: object = {}) => {
    const response = await postAsMember(workspaceId, `${workspaceConnectionsPath}${path}`, JSON.stringify(body))
    if (!response.ok) {
      const answer = await response.json().catch(() => ({}))
      throw answer.error === OAuthClientRequired.code
        ? new OAuthClientRequired(String(answer.provider))
        : refusalOf(response.status, answer)
    }
    return response.status === 201 ? ((await response.json()) as Added) : undefined
  }
  const addWithMemberSignIn = async (
    workspaceId: WorkspaceId,
    connection: ConnectionInput,
    watch: SignInWindowWatch,
  ) => {
    const { connectionId } = await signInThroughWindow(
      toolConsentChannel,
      async () => (await post(workspaceId, '', connection)) as Started,
      watch,
    )
    await post(workspaceId, `/${connectionId}/finish`)
  }
  return {
    addWorkspaceConnection: ({
      workspaceId,
      onWindowOutOfSight,
      ...connection
    }: ConnectionInput & SignInWindowWatch & { workspaceId: WorkspaceId }) =>
      connection.signIn === connectionSignIns.member
        ? addWithMemberSignIn(workspaceId, connection, { onWindowOutOfSight })
        : post(workspaceId, '', connection),
    editWorkspaceConnection: ({ workspaceId, connectionId, ...connection }: Target & Omit<ConnectionInput, 'signIn'>) =>
      post(workspaceId, `/${connectionId}/edit`, connection),
    removeWorkspaceConnection: ({ workspaceId, connectionId }: Target) => post(workspaceId, `/${connectionId}/remove`),
    reviewConnectionTools: ({ workspaceId, connectionId, markings }: Target & { markings: ToolMarking[] }) =>
      post(workspaceId, `/${connectionId}/review`, { markings }),
    setConnectionAccess: ({ workspaceId, connectionId, ...access }: Target & AccessInput) =>
      post(workspaceId, `/${connectionId}/access`, access),
  }
}
