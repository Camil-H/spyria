import { type MemberId, projectId, type WorkspaceId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { requireProjectOrganizer } from '../domain/member.ts'
import type { Name } from '../domain/name.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { id: string; workspaceId: WorkspaceId; name: Name; actorId: MemberId }

export const createProject = ({ transactor }: Dependencies, { id, workspaceId, name, actorId }: Input) =>
  transactor.run(async (unitOfWork) => {
    requireProjectOrganizer(await unitOfWork.memberships.get(actorId), actorId)
    await unitOfWork.projects.add({ id: projectId(id), workspaceId, name, archived: false })
  })
