import type { Transaction } from '@rocicorp/zero'
import type { Transact, ZeroContext } from '@spyria/db/zero-queries'
import {
  createRuntimeTransactor,
  ensureRuntimeRunning,
  expireSignIn,
  findLlmTokenChat,
  forgetAgentConversation,
  isAwaitingHost,
  isRuntimeWaitingOnHost,
  issueAgentLlmToken,
  keepWorkspaceSnapshot,
  listHostChats,
  RuntimeChatArchived,
  type RuntimePlacement,
  readAgentAccess,
  readWorkspaceSnapshot,
  rememberAgentConversation,
  retryRuntime,
  type SandboxProvider,
  touchRuntime,
} from '@spyria/runtime/published'
import type { AgentChat, AgentEndpoint, AgentRuntimes, RuntimeRetrier } from '../contracts/agent.ts'

export type { SandboxProvider }

export const createRuntimeAgentRuntimes = (
  transact: Transact,
  provider: SandboxProvider,
  placement: RuntimePlacement = {},
  billing: ZeroContext['billing'] = 'off',
): AgentRuntimes => {
  const inTransaction = <Result>(
    work: (dependencies: { transactor: ReturnType<typeof createRuntimeTransactor> }) => Promise<Result>,
  ) => transact((tx) => work({ transactor: createRuntimeTransactor(tx, billing) }))
  const accessOf = (chat: AgentChat) => inTransaction((dependencies) => readAgentAccess(dependencies, chat))
  const endpointFrom = ({ sandbox, apiKeyId, conversationId }: NonNullable<Awaited<ReturnType<typeof accessOf>>>) => ({
    sandbox,
    apiKey: provider.apiKeyOf({ ...sandbox, apiKeyId }),
    conversationId,
    transport: provider.connect(sandbox),
  })
  const endpointOf = async (chat: AgentChat): Promise<AgentEndpoint | undefined> => {
    const access = await accessOf(chat)
    return access && endpointFrom(access)
  }
  return {
    ensureRunning: async (chat) => {
      const runtime = await inTransaction((dependencies) =>
        ensureRuntimeRunning({ ...dependencies, ...placement }, { ...chat, id: crypto.randomUUID(), now: Date.now() }),
      ).catch((error: unknown) => {
        if (error instanceof RuntimeChatArchived) return undefined
        throw error
      })
      if (!runtime) return { state: 'archived' }
      if (runtime.hostWake === 'starting') return { state: 'host_starting' }
      if (runtime.hostWake === 'hours_used_up') return { state: 'hours_used_up', reason: 'limit' }
      if (runtime.hostWake === 'trial_hours_used_up') return { state: 'hours_used_up', reason: 'trial' }
      if (runtime.hostWake === 'unpaid_hours_used_up') return { state: 'hours_used_up', reason: 'unpaid' }
      if (isAwaitingHost(runtime)) return { state: 'host_offline' }
      if (['creating', 'starting', 'installing', 'stopping', 'removing'].includes(runtime.state))
        return { state: 'starting' }
      const access = runtime.state === 'running' ? await accessOf(chat) : undefined
      return access
        ? { state: 'ready', endpoint: endpointFrom(access), signedIn: access.signedIn }
        : { state: 'failed', failure: runtime.failure }
    },
    endpointOf,
    isWaitingOnHost: (chat) => inTransaction((dependencies) => isRuntimeWaitingOnHost(dependencies, chat)),
    rememberConversation: (chat, conversationId) =>
      inTransaction((dependencies) => rememberAgentConversation(dependencies, { ...chat, conversationId })),
    forgetConversation: (chat) => inTransaction((dependencies) => forgetAgentConversation(dependencies, chat)),
    issueLlmToken: (chat) => inTransaction((dependencies) => issueAgentLlmToken(dependencies, chat)),
    chatOfLlmToken: (host, token) =>
      inTransaction((dependencies) => findLlmTokenChat(dependencies, { ...host, token })),
    chatsOnHost: (host) => inTransaction((dependencies) => listHostChats(dependencies, host)),
    touch: (chat) => inTransaction((dependencies) => touchRuntime(dependencies, { ...chat, now: Date.now() })),
    expireSignIn: (chat, tool) => inTransaction((dependencies) => expireSignIn(dependencies, { ...chat, tool })),
    snapshotOf: (chat) => inTransaction((dependencies) => readWorkspaceSnapshot(dependencies, chat)),
    keepSnapshot: (chat, snapshot) =>
      inTransaction((dependencies) => keepWorkspaceSnapshot(dependencies, { ...chat, snapshot })),
  }
}

export const createZeroRuntimeRetrier = (tx: Transaction, placement: RuntimePlacement): RuntimeRetrier => ({
  retry: async (chat) => {
    await retryRuntime(
      { transactor: createRuntimeTransactor(tx), ...placement },
      { ...chat, id: crypto.randomUUID(), now: Date.now() },
    )
  },
})
