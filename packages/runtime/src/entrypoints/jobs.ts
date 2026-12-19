import type { Job } from '@spyria/db/zero-queries'
import { runtimeHostId, runtimeId } from '@spyria/kernel'
import { z } from 'zod/mini'
import type { CreatedHostSettings } from '../contracts/machine-cloud.ts'
import type { RepositoryAccess } from '../contracts/repositories.ts'
import type { SandboxProvider } from '../contracts/sandbox-provider.ts'
import { machineJobTypes } from '../domain/created-host.ts'
import { runtimeJobTypes } from '../domain/runtime.ts'
import { createTransactingZeroTransactor } from '../integrations/zero-transactor.ts'
import { bringUpRuntime } from '../operations/bring-up-runtime.ts'
import { checkWarmRuntime } from '../operations/check-warm-runtime.ts'
import { createMachine } from '../operations/create-machine.ts'
import { fillWarmPools } from '../operations/fill-warm-pools.ts'
import { removeMachine } from '../operations/remove-machine.ts'
import { removeRuntime } from '../operations/remove-runtime.ts'
import type { MachineStepDependencies, MachineStepInput } from '../operations/run-machine-step.ts'
import { startMachine } from '../operations/start-machine.ts'
import { stopMachine } from '../operations/stop-machine.ts'
import { stopRuntime } from '../operations/stop-runtime.ts'
import { sweepRuntimes } from '../operations/sweep-runtimes.ts'
import { warmUpRuntime } from '../operations/warm-up-runtime.ts'

const runtimePayload = z.object({ runtimeId: z.pipe(z.string().check(z.minLength(1)), z.transform(runtimeId)) })
const hostIdField = z.pipe(z.string().check(z.minLength(1)), z.transform(runtimeHostId))
const discardPayload = z.object({ runtimeId: z.string().check(z.minLength(1)), hostId: hostIdField })
const warmUpPayload = z.extend(runtimePayload, { hostId: hostIdField })
const machinePayload = z.object({ hostId: hostIdField, thenStart: z.optional(z.boolean()) })

export const createRuntimeJobs = (
  provider: SandboxProvider,
  {
    currentImage,
    repositories,
    warmCheckMilliseconds,
    createdHosts,
  }: {
    currentImage?: string
    repositories?: RepositoryAccess
    warmCheckMilliseconds?: number
    createdHosts?: CreatedHostSettings
  } = {},
) => {
  const dependenciesOf = (transact: Job['transact']) => ({
    transactor: createTransactingZeroTransactor(transact),
    provider,
    currentImage,
    repositories,
    warmCheckMilliseconds,
  })
  const forRuntime =
    <Result>(
      job: (dependencies: ReturnType<typeof dependenciesOf>, input: Parameters<typeof bringUpRuntime>[1]) => Result,
    ) =>
    ({ workspaceId, payload, isLastAttempt, transact }: Job) =>
      job(dependenciesOf(transact), { workspaceId, ...runtimePayload.parse(payload), now: Date.now(), isLastAttempt })
  const forMachine =
    (
      step: (dependencies: MachineStepDependencies, input: MachineStepInput & { thenStart: boolean }) => Promise<void>,
    ) =>
    ({ workspaceId, payload, isLastAttempt, transact }: Job) => {
      const { hostId, thenStart = false } = machinePayload.parse(payload)
      return step(
        { transactor: createTransactingZeroTransactor(transact), createdHosts },
        { workspaceId, hostId, thenStart, now: Date.now(), isLastAttempt },
      )
    }
  return {
    [runtimeJobTypes.create]: forRuntime(bringUpRuntime),
    [runtimeJobTypes.start]: forRuntime(bringUpRuntime),
    [runtimeJobTypes.stop]: forRuntime(stopRuntime),
    [runtimeJobTypes.remove]: forRuntime(removeRuntime),
    [runtimeJobTypes.warmUp]: ({ workspaceId, payload, isLastAttempt, transact }: Job) =>
      warmUpRuntime(dependenciesOf(transact), {
        workspaceId,
        ...warmUpPayload.parse(payload),
        now: Date.now(),
        isLastAttempt,
      }),
    [runtimeJobTypes.warmCheck]: forRuntime(checkWarmRuntime),
    [runtimeJobTypes.discard]: ({ workspaceId, payload }: Job) =>
      provider.remove({ workspaceId, ...discardPayload.parse(payload) }),
    [runtimeJobTypes.sweep]: ({ workspaceId, transact }: Job) =>
      sweepRuntimes(
        { transactor: createTransactingZeroTransactor(transact), createdHosts },
        { workspaceId, now: Date.now() },
      ),
    [machineJobTypes.create]: forMachine(createMachine),
    [machineJobTypes.start]: forMachine(startMachine),
    [machineJobTypes.stop]: forMachine(stopMachine),
    [machineJobTypes.remove]: forMachine(removeMachine),
    [runtimeJobTypes.warm]: ({ workspaceId, transact }: Job) =>
      fillWarmPools(dependenciesOf(transact), { workspaceId, now: Date.now() }),
  }
}
