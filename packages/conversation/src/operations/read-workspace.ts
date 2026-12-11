import { type ChatPermission, type MemberId, requireChatPermission } from '@spyria/kernel'
import type { AgentChat } from '../contracts/agent.ts'
import { allowedRuntimeMediaFormatOf, isRuntimeMediaPath } from '../domain/attachments.ts'
import { ChatFrozen, RuntimeMediaUnavailable } from '../domain/errors.ts'
import { isFrozen } from '../domain/message.ts'
import {
  agentWorkspacePathOf,
  branchReads,
  completeSnapshotOf,
  snapshotReadingOf,
  type WorkspaceRead,
} from '../domain/workspace-reads.ts'
import type { AgentDependencies } from './agent-turn.ts'

type Dependencies = Pick<AgentDependencies, 'transactor' | 'runtimes' | 'agentClient'>
type Input = { chat: AgentChat; memberId: MemberId }

const permittedChat = ({ transactor }: Dependencies, { chat, memberId }: Input, permission: ChatPermission) =>
  transactor.run(async ({ chats }) => {
    await requireChatPermission(chats, chat.chatId, memberId, permission)
    return chats.get(chat.chatId)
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
  return { content, mediaType: allowedRuntimeMediaFormatOf(content).mediaType }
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
