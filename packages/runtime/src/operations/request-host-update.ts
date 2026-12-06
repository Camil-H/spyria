import type { MemberId, RuntimeHostId, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { HostDoesNotUpdateItself } from '../domain/errors.ts'
import { updatesItself } from '../domain/host-version.ts'
import { assertCanManage, assertNotRemoved } from '../domain/runtime-host.ts'

type Dependencies = { transactor: RuntimeTransactor }
type Input = {
  workspaceId: WorkspaceId
  memberId: MemberId
  permissions: readonly WorkspacePermission[]
  hostId: RuntimeHostId
}

export const requestHostUpdate = (
  { transactor }: Dependencies,
  { workspaceId, memberId, permissions, hostId }: Input,
) =>
  transactor.run(async ({ runtimeHosts }) => {
    const host = assertCanManage(assertNotRemoved(await runtimeHosts.get(workspaceId, hostId)), memberId, permissions)
    if (!updatesItself(host)) throw new HostDoesNotUpdateItself()
    return { workspaceId, hostId: host.id }
  })
