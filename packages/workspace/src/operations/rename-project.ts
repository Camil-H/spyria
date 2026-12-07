import type { MemberId, ProjectId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import { requireProjectOrganizer } from '../domain/member.ts'
import type { Name } from '../domain/name.ts'
import { renamedProject } from '../domain/project.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { projectId: ProjectId; name: Name; actorId: MemberId }

export const renameProject = ({ transactor }: Dependencies, { projectId, name, actorId }: Input) =>
  transactor.run(async (unitOfWork) => {
    requireProjectOrganizer(await unitOfWork.memberships.get(actorId), actorId)
    await unitOfWork.projects.save(renamedProject(await unitOfWork.projects.get(projectId), name))
  })
