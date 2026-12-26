import { type BillingCommands, createHttpBillingCommands } from '@spyria/billing/server'
import {
  type AgentStream,
  type ConversationCommands,
  conversationMutators,
  createHttpChatCommands,
  createHttpHistoryCommands,
  createStoreDraftRepository,
  saveDraft,
} from '@spyria/conversation/server'
import { type AccountWorkspace, createZeroStore, type Store, type WorkspaceSession } from '@spyria/db/zero-store'
import { type ChatId, githubServerName, type MemberId, unreachableMessage, type WorkspaceId } from '@spyria/kernel'
import { type OnboardingCommands, onboardingMutators } from '@spyria/onboarding/server'
import type { PanelCommands } from '@spyria/panel'
import {
  createHttpActiveSessions,
  createHttpGitHubConnection,
  createHttpLlmCredentialAdder,
  createHttpToolConnections,
  createHttpWorkspaceConnections,
  type ProfileCommands,
  profileMutators,
} from '@spyria/profile/server'
import { createHttpRuntimeHostCommands, type RuntimeCommands, runtimeMutators } from '@spyria/runtime/server'
import type { Session } from '@spyria/session'
import { reconnectDelayOf } from '@spyria/ui'
import {
  createHttpAuditLogCommands,
  createHttpBudgetCommands,
  createHttpSpendCommands,
  type UsageCommands,
} from '@spyria/usage/server'
import {
  createHttpDomainClaimCommands,
  createHttpGitHubCommands,
  createHttpSpyriaVersionCommands,
  createHttpSsoSettingsCommands,
  type WorkspaceCommands,
  workspaceMutators,
} from '@spyria/workspace/server'
import { logOut, renew, sharedAuthMode, signInWithPopup, submitInPopup } from './auth.ts'

const zeroCacheURL = new URL(import.meta.env.VITE_ZERO_URL ?? 'http://localhost:4848', location.origin).href
const testStack =
  import.meta.env.MODE === 'e2e'
    ? (window as Window & { spyriaTestStack?: { zeroCacheURL: string } }).spyriaTestStack
    : undefined

let storeCount = 0

const fetchOrUnreachable = (path: string, init: RequestInit) =>
  fetch(path, init).catch((cause: unknown) => {
    throw new Error(unreachableMessage, { cause })
  })

type CommandInput = { workspaceId: WorkspaceId; [argument: string]: unknown }
type Mutator = (args: never) => Parameters<Store['mutate']>[1]

export type Application = {
  store: Store
  session: Session
  workspaceCommands: WorkspaceCommands
  conversationCommands: ConversationCommands
  agentStream: AgentStream
  panelCommands: PanelCommands
  profileCommands: ProfileCommands
  runtimeCommands: RuntimeCommands
  usageCommands: UsageCommands
  billingCommands: BillingCommands
  onboardingCommands: OnboardingCommands
}

const notSignedInCloseCode = 4001

const createBrowserConnector =
  (store: Store): PanelCommands['openBrowser'] =>
  ({ workspaceId, chatId }, onMessage) => {
    let socket: WebSocket | undefined
    let isClosed = false
    let hasRenewed = false
    const open = () => {
      const opened = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/browser`)
      socket = opened
      opened.onopen = () => opened.send(JSON.stringify({ type: 'open', token: store.tokenOf(workspaceId), chatId }))
      opened.onmessage = (message) => {
        hasRenewed = false
        onMessage(JSON.parse(String(message.data)))
      }
      opened.onclose = async (event) => {
        if (isClosed || socket !== opened) return
        if (event.code !== notSignedInCloseCode || hasRenewed)
          return onMessage({ type: 'state', state: 'disconnected' })
        hasRenewed = true
        await store.renewSession(workspaceId).catch(console.error)
        if (!isClosed) open()
      }
    }
    open()
    return {
      send: (message) => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
      },
      close: () => {
        isClosed = true
        socket?.close()
      },
    }
  }

const createAgentStream = (store: Store): AgentStream => {
  type Listener = Parameters<AgentStream['subscribe']>[2]
  const listenersByWorkspace = new Map<WorkspaceId, Map<ChatId, Set<Listener>>>()
  const socketByWorkspace = new Map<WorkspaceId, WebSocket>()
  const failedConnectionsByWorkspace = new Map<WorkspaceId, number>()
  const sendTo = (workspaceId: WorkspaceId, frame: object) => {
    const socket = socketByWorkspace.get(workspaceId)
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
  }
  const connect = (workspaceId: WorkspaceId) => {
    const socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/stream`)
    socketByWorkspace.set(workspaceId, socket)
    socket.onopen = () => {
      sendTo(workspaceId, { type: 'auth', token: store.tokenOf(workspaceId) })
      for (const chatId of listenersByWorkspace.get(workspaceId)?.keys() ?? [])
        sendTo(workspaceId, { type: 'subscribe', chatId })
    }
    socket.onmessage = (message) => {
      failedConnectionsByWorkspace.delete(workspaceId)
      const frame = JSON.parse(String(message.data))
      if (frame.subscribed) return
      for (const listener of listenersByWorkspace.get(workspaceId)?.get(frame.chatId) ?? []) listener(frame)
    }
    socket.onclose = async (event) => {
      if (socketByWorkspace.get(workspaceId) !== socket) return
      socketByWorkspace.delete(workspaceId)
      if (event.code === notSignedInCloseCode) await store.renewSession(workspaceId).catch(console.error)
      if (!listenersByWorkspace.get(workspaceId)?.size || !store.signedInWorkspaceIds().has(workspaceId)) return
      const failedConnections = failedConnectionsByWorkspace.get(workspaceId) ?? 0
      failedConnectionsByWorkspace.set(workspaceId, failedConnections + 1)
      setTimeout(reconnect, reconnectDelayOf(failedConnections), workspaceId)
    }
  }
  const reconnect = (workspaceId: WorkspaceId) => {
    if (!socketByWorkspace.has(workspaceId)) connect(workspaceId)
  }
  store.onSessionRenewed((workspaceId) => sendTo(workspaceId, { type: 'auth', token: store.tokenOf(workspaceId) }))
  return {
    subscribe: (workspaceId, chatId, listener) => {
      const listenersByChat = listenersByWorkspace.get(workspaceId) ?? new Map<ChatId, Set<Listener>>()
      listenersByWorkspace.set(workspaceId, listenersByChat)
      const listeners = listenersByChat.get(chatId) ?? new Set()
      if (listeners.size === 0) sendTo(workspaceId, { type: 'subscribe', chatId })
      listenersByChat.set(chatId, listeners.add(listener))
      reconnect(workspaceId)
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        listenersByChat.delete(chatId)
        sendTo(workspaceId, { type: 'unsubscribe', chatId })
      }
    },
  }
}

export const createApp = async (
  memberId: MemberId,
  defaultWorkspaceId: WorkspaceId,
  sessions: readonly WorkspaceSession[],
  accountWorkspaces: readonly AccountWorkspace[],
  instance: { deployment: string; version: string; hostImage?: string; createdHostLimit?: number },
): Promise<Application | undefined> => {
  const store = createZeroStore({
    memberId,
    sessions,
    accountWorkspaces,
    renew,
    cacheURL: testStack?.zeroCacheURL ?? zeroCacheURL,
    billing: (await sharedAuthMode()).billing,
    logLevel: testStack && 'debug',
    mutators: {
      ...workspaceMutators,
      ...conversationMutators,
      ...profileMutators,
      ...runtimeMutators,
      ...onboardingMutators,
    },
    draftStorage: localStorage,
    syncedTablesStorage: localStorage,
  })
  storeCount++
  if (testStack) Object.assign(window, { spyriaZeroDiagnostics: () => ({ storeCount, ...store.diagnostics() }) })
  if ((await store.whenReadable(defaultWorkspaceId)) === 'closed') {
    await store.close()
    return undefined
  }
  const mutate = async (mutator: Mutator, input: CommandInput) => {
    const id = crypto.randomUUID()
    const { confirmation } = await store.mutate(input.workspaceId, mutator({ ...input, id } as never))
    return { id, confirmation }
  }
  const mutateConfirmed = (mutator: Mutator) => async (input: CommandInput) => {
    const { id, confirmation } = await mutate(mutator, input)
    await confirmation
    return id
  }
  const mutateIntoNewChat = (mutator: Mutator) => async (input: CommandInput) => {
    const newChatId = crypto.randomUUID()
    await (await mutate(mutator, { ...input, chatId: newChatId })).confirmation
    return newChatId
  }
  const commandsOf = <Commands>(mutators: Record<string, Mutator>, overrides: Partial<Commands>) =>
    ({
      ...Object.fromEntries(
        Object.entries(mutators).map(([name, mutator]) => [
          name,
          async (input: CommandInput) => (await mutate(mutator, input)).id,
        ]),
      ),
      ...overrides,
    }) as Commands
  const drafts = createStoreDraftRepository(store)
  const postAsMember = (workspaceId: WorkspaceId, path: string, body?: BodyInit) =>
    fetchOrUnreachable(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${store.tokenOf(workspaceId)}`,
        'content-type': body instanceof Blob ? 'application/octet-stream' : 'application/json',
      },
      body,
    })
  const fetchAsMember = (workspaceId: WorkspaceId, path: string, method = 'GET') =>
    fetchOrUnreachable(path, { method, headers: { authorization: `Bearer ${store.tokenOf(workspaceId)}` } })
  const toolConnections = createHttpToolConnections(fetchAsMember)
  const githubConnection = createHttpGitHubConnection(fetchAsMember)
  const githubCommands = createHttpGitHubCommands(postAsMember, fetchAsMember)
  const activeSessions = createHttpActiveSessions(fetchAsMember)
  const ssoSettingsCommands = createHttpSsoSettingsCommands(postAsMember, fetchAsMember)
  const spyriaVersionCommands = createHttpSpyriaVersionCommands(postAsMember, fetchAsMember)
  const billingCommands = createHttpBillingCommands(postAsMember, fetchAsMember)
  const whenChatSynced = (chatId: ChatId) =>
    new Promise<void>((resolve) => {
      const isSynced = () => store.read().chats.some(({ id }) => id === chatId)
      const unsubscribe = store.subscribe(() => {
        if (!isSynced()) return
        unsubscribe()
        resolve()
      })
      if (isSynced()) {
        unsubscribe()
        resolve()
      }
    })
  const conversationCommands = commandsOf<ConversationCommands>(conversationMutators.conversation, {
    saveDraft: (input) => saveDraft({ drafts }, { ...input, memberId }),
    ...createHttpChatCommands(postAsMember, fetchAsMember, store.tokenOf),
    ...createHttpHistoryCommands(postAsMember, fetchAsMember),
    connectTool: (input) =>
      input.tool === githubServerName ? githubConnection.connectGitHub(input) : toolConnections.connectTool(input),
    startRuntimeFromMessage: mutateIntoNewChat(conversationMutators.conversation.startRuntimeFromMessage),
    forkChat: mutateIntoNewChat(conversationMutators.conversation.forkChat),
    listBranches: githubCommands.listBranches,
    listRepositories: githubCommands.listRepositories,
    sendMessage: mutateConfirmed(conversationMutators.conversation.sendMessage),
    inviteMember: mutateConfirmed(conversationMutators.conversation.inviteMember),
    changeMemberRole: mutateConfirmed(conversationMutators.conversation.changeMemberRole),
    removeMember: mutateConfirmed(conversationMutators.conversation.removeMember),
    joinChat: mutateConfirmed(conversationMutators.conversation.joinChat),
    leaveChat: mutateConfirmed(conversationMutators.conversation.leaveChat),
    stopAgent: mutateConfirmed(conversationMutators.conversation.stopAgent),
    switchContinueOnItsOwn: mutateConfirmed(conversationMutators.conversation.switchContinueOnItsOwn),
    retryAgent: mutateConfirmed(conversationMutators.conversation.retryAgent),
    restartSession: mutateConfirmed(conversationMutators.conversation.restartSession),
    stopRuntime: mutateConfirmed(conversationMutators.conversation.stopRuntime),
  })
  const agentStream = createAgentStream(store)
  return {
    store,
    session: {
      memberId,
      defaultWorkspaceId,
      ...instance,
      signedInWorkspaceIds: store.signedInWorkspaceIds,
      subscribe: store.subscribe,
      signOut: async (workspaceId) => {
        await logOut(workspaceId).catch(console.error)
        await store.signOut(workspaceId)
      },
      signIn: async (workspaceId) => {
        if ((await signInWithPopup({ workspace: workspaceId })).status !== 'signed_in') return
        const session = await renew(workspaceId)
        if (session) await store.signIn(session)
      },
    },
    workspaceCommands: commandsOf<WorkspaceCommands>(workspaceMutators.workspace, {
      openDirectChat: mutateConfirmed(workspaceMutators.workspace.openDirectChat),
      moveChat: mutateConfirmed(workspaceMutators.workspace.moveChat),
      reorderChats: mutateConfirmed(workspaceMutators.workspace.reorderChats),
      archiveChat: mutateConfirmed(workspaceMutators.workspace.archiveChat),
      archiveProject: mutateConfirmed(workspaceMutators.workspace.archiveProject),
      changeVisibility: mutateConfirmed(workspaceMutators.workspace.changeVisibility),
      inviteMember: mutateConfirmed(workspaceMutators.workspace.inviteMember),
      revokeInvite: mutateConfirmed(workspaceMutators.workspace.revokeInvite),
      changeMemberRole: mutateConfirmed(workspaceMutators.workspace.changeMemberRole),
      removeMember: mutateConfirmed(workspaceMutators.workspace.removeMember),
      endMemberSessions: mutateConfirmed(workspaceMutators.workspace.endMemberSessions),
      changeGuestAccess: mutateConfirmed(workspaceMutators.workspace.changeGuestAccess),
      transferChat: mutateConfirmed(workspaceMutators.workspace.transferChat),
      setDevLoop: mutateConfirmed(workspaceMutators.workspace.setDevLoop),
      setSetupCommands: mutateConfirmed(workspaceMutators.workspace.setSetupCommands),
      setBrowserSettings: mutateConfirmed(workspaceMutators.workspace.setBrowserSettings),
      setRepositoryAccess: mutateConfirmed(workspaceMutators.workspace.setRepositoryAccess),
      createChatRole: mutateConfirmed(workspaceMutators.workspace.createChatRole),
      updateChatRole: mutateConfirmed(workspaceMutators.workspace.updateChatRole),
      deleteChatRole: mutateConfirmed(workspaceMutators.workspace.deleteChatRole),
      createWorkspaceRole: mutateConfirmed(workspaceMutators.workspace.createWorkspaceRole),
      updateWorkspaceRole: mutateConfirmed(workspaceMutators.workspace.updateWorkspaceRole),
      deleteWorkspaceRole: mutateConfirmed(workspaceMutators.workspace.deleteWorkspaceRole),
      deleteWorkspace: async (input) => {
        await mutateConfirmed(workspaceMutators.workspace.deleteWorkspace)(input)
        await store.signOut(input.workspaceId)
        location.assign('/')
        return input.workspaceId
      },
      ...ssoSettingsCommands,
      ...spyriaVersionCommands,
      readSeatNotice: billingCommands.readSeatNotice,
      ...createHttpDomainClaimCommands(postAsMember, fetchAsMember),
      confirmSsoSettings: async ({ workspaceId, form }) => {
        const outcome = await submitInPopup(form, '/auth/workspace-sso')
        if (outcome.status === 'signed_in') await store.renewSession(workspaceId)
        return outcome
      },
      stopSso: async (input) => {
        await ssoSettingsCommands.stopSso(input)
        await store.signOut(input.workspaceId)
        location.assign('/')
      },
      ...githubCommands,
      createDevChat: async (input) => {
        const chatId = await githubCommands.createDevChat(input)
        await whenChatSynced(chatId)
        return chatId
      },
      joinChat: mutateConfirmed(conversationMutators.conversation.joinChat),
      leaveChat: mutateConfirmed(conversationMutators.conversation.leaveChat),
    }),
    conversationCommands,
    agentStream,
    panelCommands: { ...conversationCommands, openBrowser: createBrowserConnector(store) },
    profileCommands: commandsOf<ProfileCommands>(profileMutators.profile, {
      addLlmCredential: createHttpLlmCredentialAdder(postAsMember),
      ...toolConnections,
      ...createHttpWorkspaceConnections(postAsMember),
      ...githubConnection,
      ...activeSessions,
      signOutEverywhere: async (input) => {
        await activeSessions.signOutEverywhere(input)
        await store.signOut(input.workspaceId)
        location.assign('/')
      },
    }),
    runtimeCommands: commandsOf<RuntimeCommands>(runtimeMutators.runtime, {
      ...createHttpRuntimeHostCommands(postAsMember, fetchAsMember),
      removeHost: mutateConfirmed(runtimeMutators.runtime.removeHost),
      editCreatedHost: mutateConfirmed(runtimeMutators.runtime.editCreatedHost),
      startCreatedHost: mutateConfirmed(runtimeMutators.runtime.startCreatedHost),
      restartCreatedHost: mutateConfirmed(runtimeMutators.runtime.restartCreatedHost),
    }),
    usageCommands: {
      ...createHttpAuditLogCommands(postAsMember, fetchAsMember),
      ...createHttpSpendCommands(fetchAsMember),
      ...createHttpBudgetCommands(postAsMember, fetchAsMember),
    },
    billingCommands,
    onboardingCommands: commandsOf<OnboardingCommands>(onboardingMutators.onboarding, {}),
  }
}
