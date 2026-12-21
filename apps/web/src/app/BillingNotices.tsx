import { BillingNotice } from '@spyria/billing'
import type { WorkspaceId } from '@spyria/kernel'
import { useWorkspacePermissions } from '@spyria/workspace'
import { use } from 'react'
import { sharedAuthMode } from './auth.ts'

export const BillingNotices = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const permissions = useWorkspacePermissions(workspaceId)
  const { billing } = use(sharedAuthMode())
  return billing === 'stripe' && permissions.includes('billing.manage') ? (
    <BillingNotice key={workspaceId} workspaceId={workspaceId} />
  ) : null
}
