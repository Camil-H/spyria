import type { ChatId, WorkspaceId } from '@spyria/kernel'
import type { RuntimeTransactor } from '../contracts/transactor.ts'
import { pauseStepOf, runtimeJobTypes, transitioned } from '../domain/runtime.ts'
import { requestRemoval } from './remove-chat-runtime.ts'

type Dependencies = { transactor: RuntimeTransactor }
type Input = { workspaceId: WorkspaceId; chatId: ChatId; now: number }

export const pauseChatRuntime = ({ transactor }: Dependencies, { workspaceId, chatId, now }: Input) =>
  transactor.run(async (unitOfWork) => {
    const runtime = await unitOfWork.runtimes.lockByChat(workspaceId, chatId)
    const step = runtime && pauseStepOf(runtime)
    if (!runtime || !step) return
    if (step === 'remove') return requestRemoval(unitOfWork, runtime, now)
    if (step === 'stopped') return unitOfWork.runtimes.save(transitioned(runtime, 'stopped', now))
    await unitOfWork.runtimes.save(transitioned(runtime, 'stopping', now))
    await unitOfWork.jobs.enqueue(workspaceId, runtimeJobTypes.stop, { runtimeId: runtime.id })
  })
