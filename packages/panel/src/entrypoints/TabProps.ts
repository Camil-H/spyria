import type { ChatId, WorkspaceId } from '@spyria/kernel'
import type { ComponentType } from 'react'

export type PanelProps = {
  workspaceId: WorkspaceId
  chatId: ChatId
  Markdown: ComponentType<{ text: string }>
  FilePreview: ComponentType<{ chatId: ChatId; path: string }>
  onNewVersion: (path: string, file: File) => void
}
export type TabProps = PanelProps & { actionsSlot: HTMLElement | null }
