import { ChartColumn, FileDiff, FolderTree, Globe, type LucideIcon, Plug, Users } from 'lucide-react'
import { type ComponentType, lazy, type ReactNode, Suspense, useState } from 'react'
import type { PanelTabId } from '../queries/get-panel-tabs.ts'
import { BrowserTab } from './BrowserTab.tsx'
import { FilesTab } from './FilesTab.tsx'
import type { PanelProps, TabProps } from './TabProps.ts'

const ChangesTab = lazy(() => import('./ChangesTab.tsx'))
const ConnectionsTab = lazy(() => import('./ConnectionsTab.tsx'))
const MembersTab = lazy(() => import('./MembersTab.tsx'))

export const panelTabs: Record<
  PanelTabId,
  { label: string; Icon: LucideIcon; Component: ComponentType<TabProps> | null }
> = {
  changes: { label: 'Changes', Icon: FileDiff, Component: ChangesTab },
  files: { label: 'Files', Icon: FolderTree, Component: FilesTab },
  browser: { label: 'Browser', Icon: Globe, Component: BrowserTab },
  usage: { label: 'Usage', Icon: ChartColumn, Component: null },
  connections: { label: 'Connected tools', Icon: Plug, Component: ConnectionsTab },
  members: { label: 'Members', Icon: Users, Component: MembersTab },
}

export const TabBody = ({
  tabId,
  usageTab,
  titleStart,
  ...panelProps
}: PanelProps & { tabId: PanelTabId; usageTab: ReactNode; titleStart?: ReactNode }) => {
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null)
  const { label, Component } = panelTabs[tabId]
  return (
    <>
      <div className="flex min-h-11 flex-wrap items-center gap-2 border-b border-line px-4 py-1.5">
        {titleStart}
        <h2 className="mr-auto text-sm font-medium">{label}</h2>
        <div
          ref={setActionsSlot}
          className="flex flex-wrap items-center justify-end gap-2 [&>button]:whitespace-nowrap"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4 text-ink">
        <Suspense>{Component ? <Component {...panelProps} actionsSlot={actionsSlot} /> : usageTab}</Suspense>
      </div>
    </>
  )
}
