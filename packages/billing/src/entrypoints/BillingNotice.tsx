import type { WorkspaceId } from '@spyria/kernel'
import { calloutClass, inlineActionClass } from '@spyria/ui'
import { useEffect, useState } from 'react'
import type { PlanBillingView } from '../domain/billing-view.ts'
import { seatsLabelOf } from './format.ts'
import { PaymentFailedNotice } from './PaymentFailedNotice.tsx'
import { useBillingCommands } from './providers.tsx'

export const BillingNotice = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useBillingCommands()
  const [plan, setPlan] = useState<PlanBillingView | null>(null)
  useEffect(() => {
    commands.readBilling({ workspaceId }).then(
      (view) => setPlan(view.plan),
      () => setPlan(null),
    )
  }, [commands, workspaceId])
  if (!plan) return null
  const dismiss = async (purchaseId: string) =>
    setPlan((await commands.dismissSeatPurchase({ workspaceId, purchaseId })).plan)
  return (
    <section aria-label="Billing notices" className="flex flex-col gap-2 px-6 pt-4 empty:hidden">
      {plan.graceEndsAt && <PaymentFailedNotice workspaceId={workspaceId} graceEndsAt={plan.graceEndsAt} />}
      {plan.purchases.map((purchase) => (
        <p key={purchase.id} role="status" className={`${calloutClass} flex flex-wrap items-center gap-x-3`}>
          <span className="flex-1">
            {purchase.memberName
              ? `${purchase.memberName} joined and a seat was bought for the Team plan.`
              : `${seatsLabelOf(purchase.seats)} bought for the Team plan.`}
          </span>
          <button type="button" className={inlineActionClass} onClick={() => dismiss(purchase.id)}>
            Dismiss
          </button>
        </p>
      ))}
    </section>
  )
}
