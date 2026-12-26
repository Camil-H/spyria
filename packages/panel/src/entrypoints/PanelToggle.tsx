import { useQuery } from '@spyria/db/react'
import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import { IconButton } from '@spyria/ui'
import { PanelRightClose, PanelRightOpen } from 'lucide-react'
import { getPanelTabs } from '../queries/get-panel-tabs.ts'
import { panelToggleLabelOf, usePanel } from './providers.tsx'

export const PanelToggle = ({ workspaceId, chatId }: { workspaceId: WorkspaceId; chatId: ChatId }) => {
  const { isOpen, toggle } = usePanel()
  const { memberId } = useSession()
  const tabIds = useQuery(getPanelTabs, workspaceId, chatId, memberId)
  if (tabIds?.length === 0) return null
  return (
    <span className="contents max-md:hidden">
      <IconButton
        label={panelToggleLabelOf(isOpen)}
        shortcut="r"
        icon={isOpen ? PanelRightClose : PanelRightOpen}
        onClick={toggle}
      />
    </span>
  )
}
