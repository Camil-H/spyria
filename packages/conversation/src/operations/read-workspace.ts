import { type ChatPermission, type MemberId, requireChatPermission } from '@spyria/kernel'
import type { AgentChat } from '../contracts/agent.ts'
import { allowedMediaFormatOf, isRuntimeMediaPath } from '../domain/attachments.ts'
import {
  ChatFrozen,
  RuntimeMediaUnavailable,
  WorkspaceDownloadsBusy,
  WorkspaceDownloadTooLarge,
  WorkspaceFileChanged,
  WorkspaceFileUnavailable,
} from '../domain/errors.ts'
import { isFrozen } from '../domain/message.ts'
import { chunkRangeOf, type DownloadFailure, downloadNameOf } from '../domain/workspace-downloads.ts'
import {
  agentWorkspacePathOf,
  branchReads,
  completeSnapshotOf,
  snapshotReadingOf,
  type WorkspaceRead,
} from '../domain/workspace-reads.ts'
import type { AgentDependencies } from './agent-turn.ts'
import { requireChatRepository } from './chat-repository-access.ts'

type Dependencies = Pick<AgentDependencies, 'transactor' | 'runtimes' | 'agentClient'>
type Input = { chat: AgentChat; memberId: MemberId }

const permittedChat = ({ transactor }: Dependencies, { chat, memberId }: Input, permission: ChatPermission) =>
  transactor.run(async (unitOfWork) => {
    await requireChatPermission(unitOfWork.chats, chat.chatId, memberId, permission)
    await requireChatRepository(unitOfWork, chat.chatId, memberId)
    return unitOfWork.chats.get(chat.chatId)
  })

const liveReadingOf = async ({ runtimes, agentClient }: Dependencies, chat: AgentChat, path: string) => {
  const endpoint = await runtimes.endpointOf(chat)
  return endpoint && agentClient.readWorkspace(endpoint, path).catch(() => undefined)
}

export const readWorkspace = async (
  dependencies: Dependencies,
  input: Input & { read: WorkspaceRead; path: string },
) => {
  const { type, baseBranch } = await permittedChat(dependencies, input, 'chat.read')
  const { chat, read, path } = input
  if (type !== 'runtime' || (branchReads.includes(read) && !baseBranch)) return { isLive: false }
  const reading = await liveReadingOf(dependencies, chat, agentWorkspacePathOf(read, path, baseBranch ?? ''))
  if (reading) return { isLive: true, ...reading }
  return { isLive: false, ...snapshotReadingOf(await dependencies.runtimes.snapshotOf(chat), read, path) }
}

export const readRuntimeMedia = async (dependencies: Dependencies, input: Input & { path: string }) => {
  const { type } = await permittedChat(dependencies, input, 'chat.read')
  const endpoint =
    type === 'runtime' && isRuntimeMediaPath(input.path) && (await dependencies.runtimes.endpointOf(input.chat))
  const content = endpoint
    ? await dependencies.agentClient.readMedia(endpoint, input.path).catch(() => undefined)
    : undefined
  if (!content) throw new RuntimeMediaUnavailable()
  return { content, mediaType: allowedMediaFormatOf(content).mediaType }
}

const downloadRefusals: Record<DownloadFailure, () => Error> = {
  missing: () => new WorkspaceFileUnavailable(),
  too_large: () => new WorkspaceDownloadTooLarge(),
  changed: () => new WorkspaceFileChanged(),
  busy: () => new WorkspaceDownloadsBusy(),
}

export const downloadWorkspaceFiles = async (dependencies: Dependencies, input: Input & { path: string }) => {
  const { type, name: chatName } = await permittedChat(dependencies, input, 'chat.read')
  const endpoint = type === 'runtime' ? await dependencies.runtimes.endpointOf(input.chat) : undefined
  if (!endpoint) throw new WorkspaceFileUnavailable()
  const prepared = await dependencies.agentClient
    .prepareDownload(endpoint, input.path)
    .catch((): { failure: DownloadFailure } => ({ failure: 'missing' }))
  if ('failure' in prepared) throw downloadRefusals[prepared.failure]()
  let position = 0
  const forget = () => dependencies.agentClient.forgetDownload(endpoint, prepared.token).catch(() => undefined)
  const body = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      if (position >= prepared.size) return controller.close()
      const range = chunkRangeOf(position, prepared.size)
      const chunk = await dependencies.agentClient
        .readDownloadChunk(endpoint, prepared.token, range)
        .catch(() => undefined)
      if (!chunk || chunk.length !== range.readBytes) {
        await forget()
        return controller.error(new WorkspaceFileUnavailable())
      }
      controller.enqueue(chunk.subarray(range.skippedBytes))
      position = range.start + range.readBytes
    },
    cancel: forget,
  })
  return { name: downloadNameOf(input.path, prepared.name, chatName), size: prepared.size, body }
}

export const snapshotWorkspace = async (dependencies: Dependencies, chat: AgentChat) => {
  const { baseBranch } = await dependencies.transactor.run(({ chats }) => chats.get(chat.chatId))
  const [tree, changes, commits, status] = await Promise.all([
    liveReadingOf(dependencies, chat, agentWorkspacePathOf('tree', '', '')),
    ...branchReads.map((read) =>
      baseBranch ? liveReadingOf(dependencies, chat, agentWorkspacePathOf(read, '', baseBranch)) : undefined,
    ),
  ])
  const snapshot = completeSnapshotOf({ tree, changes, commits, status }, Boolean(baseBranch))
  if (snapshot) await dependencies.runtimes.keepSnapshot(chat, snapshot)
}

export const wakeWorkspace = async (dependencies: Dependencies, input: Input) => {
  const chat = await permittedChat(dependencies, input, 'chat.post')
  if (isFrozen(chat)) throw new ChatFrozen()
  if (chat.type === 'runtime' && chat.localSession !== null) await dependencies.runtimes.ensureRunning(input.chat)
}
