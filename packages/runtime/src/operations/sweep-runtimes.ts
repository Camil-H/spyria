import type { WorkspaceId } from '@spyria/kernel'
import type { CreatedHostSettings } from '../contracts/machine-cloud.ts'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import {
  abandonedBefore,
  idleCutoffsAt,
  idleStepOf,
  runtimeJobTypes,
  type SweepWatch,
  settledAbandonedOf,
  sweepIntervalMilliseconds,
  transitioned,
  watchingHostsSinceOf,
} from '../domain/runtime.ts'
import { isHostStale } from '../domain/runtime-host.ts'
import { takeHostOffline } from './mark-host-offline.ts'
import { requestRemoval } from './remove-chat-runtime.ts'
import { settleCreatedHosts } from './settle-created-hosts.ts'

type Dependencies = { transactor: RuntimeTransactor; createdHosts?: CreatedHostSettings }

const takeStaleHostsOffline = async ({ transactor }: Dependencies, workspaceId: WorkspaceId, now: number) => {
  const onlineHosts = await transactor.run(({ runtimeHosts }) => runtimeHosts.listOnline(workspaceId))
  for (const staleHost of onlineHosts.filter((host) => isHostStale(host, now)))
    await transactor.run(async (unitOfWork) => {
      const host = await unitOfWork.runtimeHosts.get(workspaceId, staleHost.id)
      if (isHostStale(host, now)) await takeHostOffline(unitOfWork, host)
    })
}

export const sweepRuntimes = async (
  { transactor, createdHosts }: Dependencies,
  { workspaceId, now, watch }: { workspaceId: WorkspaceId; now: number; watch: SweepWatch },
) => {
  const watchingHostsSince = watchingHostsSinceOf(watch, now)
  await takeStaleHostsOffline({ transactor }, workspaceId, now)
  await settleCreatedHosts({ transactor, createdHosts }, { workspaceId, now, watchingHostsSince })
  await transactor.run(async (unitOfWork) => {
    for (const runtime of await unitOfWork.runtimes.lockIdle(workspaceId, idleCutoffsAt(now))) {
      const step = idleStepOf(runtime, now)
      if (step === 'removing') await requestRemoval(unitOfWork, runtime, now)
      if (step === 'stopping') {
        await unitOfWork.runtimes.save(transitioned(runtime, step, now))
        await unitOfWork.jobs.enqueue(workspaceId, runtimeJobTypes.stop, { runtimeId: runtime.id })
      }
    }
    for (const runtime of await unitOfWork.runtimes.lockAbandoned(workspaceId, abandonedBefore(now))) {
      const settled = settledAbandonedOf(runtime, now)
      if (settled) await unitOfWork.runtimes.save(settled)
    }
    await unitOfWork.runtimeHosts.expireClaims(workspaceId, now)
    await unitOfWork.jobs.enqueue(
      workspaceId,
      runtimeJobTypes.sweep,
      { watchingHostsSince, dueAt: now + sweepIntervalMilliseconds },
      sweepIntervalMilliseconds,
    )
    if ((await unitOfWork.workspaces.warmPoolsOf(workspaceId)).length > 0)
      await unitOfWork.jobs.enqueue(workspaceId, runtimeJobTypes.warm, {})
  })
}
