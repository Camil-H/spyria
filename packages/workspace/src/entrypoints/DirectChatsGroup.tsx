import type { WorkspaceId } from '@spyria/kernel'
import { focusRing } from '@spyria/ui'
import { useState } from 'react'
import type { Sidebar } from '../queries/get-sidebar.ts'
import { type ChatAction, type ChatAdornment, ChatRow } from './ChatRow.tsx'

const directChatsGroupName = 'DM'

export const DirectChatsGroup = ({
  workspaceId,
  directChats,
  projects,
  chatAction,
  chatAdornment,
}: {
  workspaceId: WorkspaceId
  directChats: Sidebar['directChats']
  projects: Sidebar['projects']
  chatAction: ChatAction
  chatAdornment?: ChatAdornment
}) => {
  const [isExpanded, setIsExpanded] = useState(true)
  if (directChats.length === 0) return null
  const group = { projectId: null, chatIds: directChats.map((chat) => chat.id), isDirect: true }
  return (
    <fieldset aria-label={directChatsGroupName} className="m-0 min-w-0 border-0 p-0">
      <button
        type="button"
        aria-expanded={isExpanded}
        onClick={() => setIsExpanded(!isExpanded)}
        className={`flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-left text-sm font-medium hover:bg-hover ${focusRing} aria-expanded:[&>span:first-child]:rotate-90`}
      >
        <span aria-hidden className="text-xs text-muted transition-transform">
          ▸
        </span>
        <span className="truncate">{directChatsGroupName}</span>
      </button>
      {isExpanded && (
        <ul className="ml-3 flex flex-col border-l border-line pl-1">
          {directChats.map((chat) => (
            <ChatRow
              key={chat.id}
              workspaceId={workspaceId}
              chat={chat}
              group={group}
              projects={projects}
              chatAction={chatAction}
              chatAdornment={chatAdornment}
            />
          ))}
        </ul>
      )}
    </fieldset>
  )
}
