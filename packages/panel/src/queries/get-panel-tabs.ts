import { participantIn, type Snapshot } from '@spyria/db'
import { type ChatId, isDirectChat, type MemberId, type WorkspaceId } from '@spyria/kernel'
import { panelChatIn } from './panel-chat.ts'

const allTabs = ['changes', 'files', 'browser', 'usage', 'connections', 'members'] as const

export type PanelTabId = (typeof allTabs)[number]

const runtimeTabsOfReaders = allTabs.filter((tabId) => tabId !== 'connections')
const channelTabs = ['members'] as const satisfies readonly PanelTabId[]
const directChatTabs = [] as const satisfies readonly PanelTabId[]

export const getPanelTabs = (workspaceId: WorkspaceId, chatId: ChatId, viewerId: MemberId) => (snapshot: Snapshot) => {
  const chat = panelChatIn(snapshot, workspaceId, chatId)
  if (!chat) return null
  if (isDirectChat(chat)) return directChatTabs
  if (chat.type === 'channel') return channelTabs
  const takesPart = participantIn(snapshot, workspaceId, viewerId)(chat) !== undefined
  return takesPart ? allTabs : runtimeTabsOfReaders
}

const narrowScreenTabs: readonly PanelTabId[] = ['files', 'usage', 'connections', 'members']

export const getChatScreens = (workspaceId: WorkspaceId, chatId: ChatId, viewerId: MemberId) => (snapshot: Snapshot) =>
  getPanelTabs(workspaceId, chatId, viewerId)(snapshot)?.filter((tabId) => narrowScreenTabs.includes(tabId)) ?? []
