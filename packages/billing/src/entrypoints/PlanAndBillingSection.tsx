import type { WorkspaceId } from '@spyria/kernel'
import {
  buttonClass,
  ErrorMessage,
  fieldClass,
  ghostButtonClass,
  LabelledSection,
  rowListClass,
  SettingRow,
  useGuardedAction,
  useNotifiedRun,
} from '@spyria/ui'
import { useEffect, useState } from 'react'
import type { BillingView, PlanBillingView } from '../domain/billing-view.ts'
import { dateLabelOf, priceLabelOf, seatsLabelOf, starterStopsText } from './format.ts'
import { PaymentFailedNotice } from './PaymentFailedNotice.tsx'
import { useBillingCommands } from './providers.tsx'
import { RuntimeHoursSection } from './RuntimeHoursSection.tsx'

const planTitleOf = ({ plan, interval }: PlanBillingView) => {
  if (plan === 'starter') return 'Free'
  if (plan === 'enterprise') return 'Enterprise'
  return interval === 'year' ? 'Team, billed yearly' : 'Team, billed monthly'
}

const planDescriptionOf = (plan: PlanBillingView) => {
  if (plan.plan === 'starter')
    return "Up to 5 members, no external guests, 5 tool servers, the built-in roles, and agents on members' own machines"
  if (plan.plan === 'enterprise') return 'Set by the operator of this Spyria'
  if (plan.status === 'trialing' && plan.trialEndsAt)
    return `Trial until ${dateLabelOf(plan.trialEndsAt)}, then the card is charged`
  if (plan.status === 'canceled') return 'The subscription ended'
  return plan.currentPeriodEnd ? `Renews on ${dateLabelOf(plan.currentPeriodEnd)}` : 'Active'
}

const SeatCountForm = ({
  label,
  action,
  initial,
  onSubmit,
}: {
  label: string
  action: string
  initial: number
  onSubmit: (seats: number) => Promise<unknown>
}) => {
  const [seats, setSeats] = useState(String(initial))
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  return (
    <form
      aria-label={label}
      className="flex flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault()
        void run(() => onSubmit(Number(seats)), `${label}: ${seatsLabelOf(Number(seats))}`)
      }}
    >
      <span className="flex items-center gap-2">
        <input
          type="number"
          min={1}
          aria-label={label}
          className={`${fieldClass} w-20`}
          value={seats}
          onChange={(event) => setSeats(event.target.value)}
        />
        <button type="submit" className={ghostButtonClass} disabled={isPending}>
          {action}
        </button>
      </span>
      <ErrorMessage message={errorMessage} />
    </form>
  )
}

const UpgradeRows = ({ workspaceId, plan }: { workspaceId: WorkspaceId; plan: PlanBillingView }) => {
  const commands = useBillingCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const checkout = (offer: PlanBillingView['offers'][number]['name']) =>
    run(async () => location.assign((await commands.startCheckout({ workspaceId, offer })).url))
  return (
    <>
      {plan.offers.map((offer) => (
        <SettingRow
          key={offer.name}
          title={offer.interval === 'year' ? 'Team, billed yearly' : 'Team, billed monthly'}
          description={`${priceLabelOf(offer)}. Unlimited members and guests, custom roles and runtime hosts. Starts with a 7-day trial if this workspace and your address have not had one.`}
        >
          <button type="button" className={buttonClass} disabled={isPending} onClick={() => checkout(offer.name)}>
            {offer.interval === 'year' ? 'Upgrade, yearly' : 'Upgrade to Team'}
          </button>
        </SettingRow>
      ))}
      {errorMessage && (
        <div className="px-4 py-3">
          <ErrorMessage message={errorMessage} />
        </div>
      )}
    </>
  )
}

const TeamRows = ({
  workspaceId,
  plan,
  onChange,
}: {
  workspaceId: WorkspaceId
  plan: PlanBillingView
  onChange: (view: BillingView) => void
}) => {
  const commands = useBillingCommands()
  return (
    <>
      <SettingRow
        title="Seats"
        description={`${seatsLabelOf(plan.seatsInUse)} in use of ${seatsLabelOf(plan.seatsPaid)} paid. A member or external guest takes a seat; a free seat is used before one is bought, from the start of that day.`}
      >
        <SeatCountForm
          label="Seats to buy"
          action="Buy"
          initial={1}
          onSubmit={async (seats) => onChange(await commands.buySeats({ workspaceId, seats }))}
        />
      </SettingRow>
      <SettingRow
        title="Seats at renewal"
        description="Free seats beyond this number end at the next renewal. Seats in use always renew."
      >
        <SeatCountForm
          label="Seats kept at renewal"
          action="Save"
          initial={plan.seatsAtRenewal ?? plan.seatsInUse}
          onSubmit={async (seats) => onChange(await commands.setSeatsAtRenewal({ workspaceId, seats }))}
        />
      </SettingRow>
    </>
  )
}

const PortalRow = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useBillingCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  return (
    <SettingRow title="Card and invoices" description="The card, invoices, billing address and tax id, in Stripe">
      <span className="flex flex-col gap-1">
        <button
          type="button"
          className={ghostButtonClass}
          disabled={isPending}
          onClick={() => run(async () => location.assign((await commands.openBillingPortal({ workspaceId })).url))}
        >
          Open the billing portal
        </button>
        <ErrorMessage message={errorMessage} />
      </span>
    </SettingRow>
  )
}

export const PlanAndBillingSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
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
  const isTeam = plan.plan === 'team' && plan.status !== 'canceled'
  return (
    <div className="flex flex-col gap-8">
      {plan.graceEndsAt && <PaymentFailedNotice workspaceId={workspaceId} graceEndsAt={plan.graceEndsAt} />}
      <LabelledSection title="Plan">
        <div className={rowListClass}>
          <SettingRow title={planTitleOf(plan)} description={planDescriptionOf(plan)} />
          {plan.offers.length > 0 && <UpgradeRows workspaceId={workspaceId} plan={plan} />}
          {isTeam && <TeamRows workspaceId={workspaceId} plan={plan} onChange={setView} />}
          {plan.hasBillingAccount && <PortalRow workspaceId={workspaceId} />}
        </div>
      </LabelledSection>
      {plan.runtimeHours && (
        <RuntimeHoursSection workspaceId={workspaceId} month={plan.runtimeHours} onChange={setView} />
      )}
      {isTeam && (
        <LabelledSection title="If the workspace moves to the free plan">
          <p className="text-sm text-muted">
            A payment left unpaid 72 hours after it fails, or a canceled subscription, moves the workspace to the free
            plan. {starterStopsText}
          </p>
        </LabelledSection>
      )}
    </div>
  )
}
