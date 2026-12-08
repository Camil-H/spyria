import { useQuery } from '@spyria/db/react'
import { useSession } from '@spyria/session'
import { Outlet, useParams } from 'react-router'
import { listWorkspaces } from '../queries/list-workspaces.ts'
import type { ChatAdornment } from './ChatRow.tsx'
import { ConnectionLostBanner } from './ConnectionLostBanner.tsx'
import { NoAccessScreen } from './NoAccessScreen.tsx'
import { type SearchDialog, Sidebar, type SidebarItem } from './Sidebar.tsx'
import { SignedOutScreen } from './SignedOutScreen.tsx'

export const WorkspaceLayout = ({
  chatAdornment,
  searchDialog,
  sidebarTopItem,
}: {
  chatAdornment?: ChatAdornment
  searchDialog?: SearchDialog
  sidebarTopItem?: SidebarItem
}) => {
  const { memberId, signedInWorkspaceIds } = useSession()
  const routeWorkspaceId = useParams().workspaceId
  const workspaces = useQuery(listWorkspaces, memberId)
  const workspaceId = workspaces.find((workspace) => workspace.id === routeWorkspaceId)?.id
  if (!workspaceId) return <NoAccessScreen />
  if (!signedInWorkspaceIds.has(workspaceId))
    return <SignedOutScreen workspaceId={workspaceId} workspaces={workspaces} />
  return (
    <div className="flex h-screen">
      <ConnectionLostBanner key={workspaceId} workspaceId={workspaceId} />
      <Sidebar
        workspaceId={workspaceId}
        chatAdornment={chatAdornment}
        searchDialog={searchDialog}
        topItem={sidebarTopItem}
      />
      <main className="min-w-0 flex-1 overflow-y-auto">
        <Outlet context={workspaceId} />
      </main>
    </div>
  )
}
