import type { WorkspaceId } from '@spyria/kernel'
import { cardClass, ErrorMessage, focusRing, LabelledSection, useGuardedAction } from '@spyria/ui'
import { useEffect, useState } from 'react'
import type { BillingView } from '../domain/billing-view.ts'
import { PaymentFailedNotice } from './PaymentFailedNotice.tsx'
import { PlanCards } from './PlanCards.tsx'
import { useBillingCommands } from './providers.tsx'
import { RuntimeHoursSection } from './RuntimeHoursSection.tsx'

const BillingAccountSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useBillingCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  return (
    <LabelledSection title="Billing">
      <button
        type="button"
        className={`${cardClass} flex flex-col gap-0.5 px-4 py-3 text-left text-sm hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60 md:w-1/3 ${focusRing}`}
        disabled={isPending}
        onClick={() => run(async () => location.assign((await commands.openBillingPortal({ workspaceId })).url))}
      >
        <span className="font-medium">Card and invoices</span>
        <span className="text-muted">The card, invoices, billing address and tax id</span>
      </button>
      <ErrorMessage message={errorMessage} />
    </LabelledSection>
  )
}

export const PlanAndBillingSection = ({
  workspaceId,
  enterpriseUrl,
}: {
  workspaceId: WorkspaceId
  enterpriseUrl?: string | undefined
}) => {
  const commands = useBillingCommands()
  const [view, setView] = useState<BillingView | undefined>()
  const [loadError, setLoadError] = useState<string | null>(null)
  useEffect(() => {
    commands.readBilling({ workspaceId }).then(setView, (error: Error) => setLoadError(error.message))
  }, [commands, workspaceId])
  if (loadError) return <ErrorMessage message={loadError} />
  if (!view) return null
  const plan = view.plan
  if (!plan) return <p className="text-sm text-muted">This Spyria sells no plans: the workspace has every feature.</p>
  return (
    <div className="flex flex-col gap-8">
      {plan.graceEndsAt && <PaymentFailedNotice workspaceId={workspaceId} graceEndsAt={plan.graceEndsAt} />}
      <LabelledSection title="Plan">
        <PlanCards workspaceId={workspaceId} plan={plan} enterpriseUrl={enterpriseUrl} onChange={setView} />
      </LabelledSection>
      {plan.runtimeHours && (
        <RuntimeHoursSection workspaceId={workspaceId} month={plan.runtimeHours} onChange={setView} />
      )}
      {plan.hasBillingAccount && <BillingAccountSection workspaceId={workspaceId} />}
    </div>
  )
}
