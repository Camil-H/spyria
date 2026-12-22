import type { UpgradePlan, WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import { focusRing, UpgradeLinkProvider } from '@spyria/ui'
import type { ReactNode } from 'react'
import { Link } from 'react-router'

const upgradeLinkClass = `text-ink underline ${focusRing}`

export const UpgradeLinks = ({
  workspaceId,
  permissions,
  enterpriseUrl,
  children,
}: {
  workspaceId: WorkspaceId
  permissions: readonly WorkspacePermission[]
  enterpriseUrl: string | undefined
  children: ReactNode
}) => {
  const upgradeLinkOf = (plan: UpgradePlan) => {
    if (plan === 'enterprise')
      return enterpriseUrl ? (
        <a href={enterpriseUrl} target="_blank" rel="noreferrer" className={upgradeLinkClass}>
          Upgrade.
        </a>
      ) : null
    return permissions.includes('billing.manage') ? (
      <Link to={`/w/${workspaceId}/settings/billing`} className={upgradeLinkClass}>
        Upgrade.
      </Link>
    ) : (
      'An Admin can upgrade.'
    )
  }
  return <UpgradeLinkProvider upgradeLinkOf={upgradeLinkOf}>{children}</UpgradeLinkProvider>
}
