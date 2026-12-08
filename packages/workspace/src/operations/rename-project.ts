import type { MemberId, ProjectId } from '@spyria/kernel'
import type { WorkspaceTransactor } from '../contracts/transactor.ts'
import type { Name } from '../domain/name.ts'
import { ownedProject, renamedProject } from '../domain/project.ts'

type Dependencies = { transactor: WorkspaceTransactor }
type Input = { projectId: ProjectId; name: Name; actorId: MemberId }

export const renameProject = ({ transactor }: Dependencies, { projectId, name, actorId }: Input) =>
  transactor.run(async (unitOfWork) => {
    const project = ownedProject(await unitOfWork.projects.get(projectId), actorId)
    await unitOfWork.projects.save(renamedProject(project, name))
  })
