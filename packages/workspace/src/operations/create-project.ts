import { type MemberId, projectId, type WorkspaceId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import type { Name } from '../domain/name.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { id: string; workspaceId: WorkspaceId; ownerId: MemberId; name: Name }

export const createProject = ({ transactor }: Dependencies, { id, workspaceId, ownerId, name }: Input) =>
  transactor.run((unitOfWork) =>
    unitOfWork.projects.add({ id: projectId(id), workspaceId, ownerId, name, archived: false }),
  )
