import type { UpgradePlan } from '@spyria/kernel'
import { createContext, type ReactNode, use } from 'react'

type UpgradeLinkOf = (plan: UpgradePlan) => ReactNode

const UpgradeLinkContext = createContext<UpgradeLinkOf>(() => null)
const planTitles: Record<UpgradePlan, string> = { team: 'Team', enterprise: 'Enterprise' }

export const UpgradeLinkProvider = ({
  upgradeLinkOf,
  children,
}: {
  upgradeLinkOf: UpgradeLinkOf
  children: ReactNode
}) => <UpgradeLinkContext value={upgradeLinkOf}>{children}</UpgradeLinkContext>

export const PlanFeatureNotice = ({ plan, limit }: { plan: UpgradePlan; limit?: string }) => {
  const upgradeLink = use(UpgradeLinkContext)(plan)
  return (
    <p role="note" className="text-sm text-muted">
      {limit && `${limit} `}
      {planTitles[plan]} Plan feature.{upgradeLink && <> {upgradeLink}</>}
    </p>
  )
}
