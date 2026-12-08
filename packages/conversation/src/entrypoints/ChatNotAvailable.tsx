import type { WorkspaceId } from '@spyria/kernel'
import { focusRing } from '@spyria/ui'
import { Link } from 'react-router'

export const ChatNotAvailable = ({ workspaceId }: { workspaceId: WorkspaceId }) => (
  <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
    <h2 className="text-heading">This chat doesn't exist or you don't have access</h2>
    <p className="max-w-sm text-sm text-muted">If it is private, ask someone in it to add you.</p>
    <Link to={`/w/${workspaceId}`} className={`rounded-md px-2 py-1 text-sm underline ${focusRing}`}>
      Back to the workspace
    </Link>
  </div>
)
