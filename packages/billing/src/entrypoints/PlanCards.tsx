import { planLimitsOn, type WorkspaceId } from '@spyria/kernel'
import {
  buttonClass,
  calloutClass,
  Dialog,
  ErrorMessage,
  fieldClass,
  focusRing,
  ghostButtonClass,
  IconButton,
  labelClass,
  SegmentedChoice,
  TooltipProvider,
  useGuardedAction,
  useNotifiedRun,
} from '@spyria/ui'
import { Minus, Pencil, Plus } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import type { BillingView, PlanBillingView } from '../domain/billing-view.ts'
import type { OfferName } from '../domain/offers.ts'
import type { WorkspacePlanName } from '../domain/plans.ts'
import {
  fewestSeatChangeOf,
  isSeatChangeAllowed,
  mostSeatsBoughtAtOnce,
  type SeatPlan,
  seatAdditionOf,
  seatChangeOf,
  seatPlanOf,
  steppedSeatChangeOf,
} from '../domain/seats.ts'
import { costLabelOf, dateLabelOf, priceLabelOf, seatsLabelOf, starterStopsText } from './format.ts'
import { useBillingCommands } from './providers.tsx'

type PlanChoice = 'upgrade' | 'downgrade' | 'enterprise'

const starterMembers = planLimitsOn('starter').members ?? 0

const planPurposes: Record<WorkspacePlanName, string> = {
  starter: 'To explore Spyria with a small team.',
  team: 'For teams that work with agents every day.',
  enterprise: 'For larger organizations that need admin controls and a dedicated install.',
}

const isLiveTeam = (plan: PlanBillingView) => plan.plan === 'team' && plan.status !== 'canceled'

const teamTermsOf = (plan: PlanBillingView) => {
  const monthly = plan.offers.find((offer) => offer.interval === 'month')
  const yearly = plan.offers.find((offer) => offer.interval === 'year')
  if (monthly)
    return yearly
      ? `${priceLabelOf(monthly)}, or ${costLabelOf(yearly.unitAmount, yearly.currency)} a seat a year`
      : priceLabelOf(monthly)
  if (plan.plan === 'team' && plan.interval) return plan.interval === 'year' ? 'Billed yearly' : 'Billed monthly'
  return 'Billed monthly or yearly'
}

const currentPlanStatusOf = (plan: PlanBillingView) => {
  if (plan.plan === 'enterprise') return 'Set by the operator of this Spyria'
  if (plan.plan === 'starter') return null
  if (plan.status === 'trialing' && plan.trialEndsAt)
    return `Trial until ${dateLabelOf(plan.trialEndsAt)}, then the card is charged`
  if (plan.status === 'canceled') return 'The subscription ended'
  return plan.currentPeriodEnd ? `Renews on ${dateLabelOf(plan.currentPeriodEnd)}` : null
}

const renewalLabelOf = (plan: PlanBillingView) =>
  plan.currentPeriodEnd ? `the renewal on ${dateLabelOf(plan.currentPeriodEnd)}` : 'the next renewal'

const SeatRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <dl className="flex min-h-8 items-center justify-between gap-2">
    <dt className="text-muted">{label}</dt>
    <dd className="flex items-center gap-1 font-medium">{children}</dd>
  </dl>
)

const seatsAddedEffectsOf = (seats: SeatPlan, count: number, renewal: string) => {
  const { seatsKept, seatsToBuy } = seatAdditionOf(seats, count)
  return [
    seatsKept > 0 &&
      `${seatsLabelOf(seatsKept)} that ${seatsKept === 1 ? 'was' : 'were'} ending at ${renewal} ${seatsKept === 1 ? 'is' : 'are'} kept, with no charge today.`,
    seatsToBuy > 0 &&
      `${seatsLabelOf(seatsToBuy)} ${seatsToBuy === 1 ? 'is' : 'are'} bought, charged from today until ${renewal}.`,
  ].filter((effect): effect is string => Boolean(effect))
}

const seatsRemovedEffectsOf = (seats: SeatPlan, count: number, renewal: string) => [
  `${seatsLabelOf(count)} ${count === 1 ? 'ends' : 'end'} at ${renewal}. ${count === 1 ? 'It stays' : 'They stay'} usable until then, with no refund.`,
  `From then on, the workspace pays for ${seatsLabelOf(seats.seatsAtRenewal - count)}.`,
]

const SeatsDialog = ({
  workspaceId,
  plan,
  seats,
  onChange,
  onClose,
}: {
  workspaceId: WorkspaceId
  plan: PlanBillingView
  seats: SeatPlan
  onChange: (view: BillingView) => void
  onClose: () => void
}) => {
  const commands = useBillingCommands()
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  const [changeText, setChangeText] = useState('1')
  const countId = useId()
  const typedChange = Number(changeText)
  const change = Number.isSafeInteger(typedChange) ? typedChange : 0
  const isChangeAllowed = isSeatChangeAllowed(seats, typedChange)
  const fewestSeatChange = fewestSeatChangeOf(seats)
  const { direction, seats: count } = seatChangeOf(change)
  const isRemoving = direction === 'remove'
  const renewal = renewalLabelOf(plan)
  const effects = !isChangeAllowed
    ? []
    : isRemoving
      ? seatsRemovedEffectsOf(seats, count, renewal)
      : seatsAddedEffectsOf(seats, count, renewal)
  const addSeats = async () => onChange(await commands.addSeats({ workspaceId, seats: count }))
  const removeSeats = async () =>
    onChange(await commands.setSeatsAtRenewal({ workspaceId, seats: seats.seatsAtRenewal - count }))
  const stepBy = (step: number) => setChangeText(String(steppedSeatChangeOf(seats, change + step)))
  return (
    <Dialog label="Change seats" onClose={onClose}>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!isChangeAllowed) return
          void run(
            isRemoving ? removeSeats : addSeats,
            isRemoving ? `${seatsLabelOf(count)} set to end at ${renewal}` : `${seatsLabelOf(count)} added`,
          ).then((isDone) => isDone && onClose())
        }}
      >
        <div className="flex flex-col gap-1 text-sm text-muted">
          <p>
            {seatsLabelOf(plan.seatsPaid)} paid: {plan.seatsInUse} in use, {seats.available} available
          </p>
          {seats.endingAtRenewal > 0 && (
            <p>
              {seats.endingAtRenewal} ending at{' '}
              {plan.currentPeriodEnd ? `the renewal (${dateLabelOf(plan.currentPeriodEnd)})` : 'the next renewal'}
            </p>
          )}
        </div>
        <div className={labelClass}>
          <label htmlFor={countId}>{isRemoving ? 'Seats to remove' : 'Seats to add'}</label>
          <span className="flex items-center gap-2">
            <TooltipProvider delayDuration={300}>
              <IconButton
                label="One seat fewer"
                icon={Minus}
                disabled={change <= fewestSeatChange}
                onClick={() => stepBy(-1)}
              />
              <input
                id={countId}
                type="number"
                required
                min={fewestSeatChange}
                max={mostSeatsBoughtAtOnce}
                step={1}
                data-initial-focus
                className={`${fieldClass} flex-1 text-center [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`}
                value={changeText}
                onChange={(event) => setChangeText(event.target.value)}
              />
              <IconButton
                label="One seat more"
                icon={Plus}
                disabled={change >= mostSeatsBoughtAtOnce}
                onClick={() => stepBy(1)}
              />
            </TooltipProvider>
          </span>
        </div>
        {effects.length > 0 && (
          <div aria-live="polite" className="flex flex-col gap-1 text-sm text-muted">
            {effects.map((effect) => (
              <p key={effect}>{effect}</p>
            ))}
          </div>
        )}
        <button type="submit" className={buttonClass} disabled={isPending || !isChangeAllowed}>
          {isRemoving ? 'Remove' : 'Add'} {isChangeAllowed ? seatsLabelOf(count) : 'seats'}
        </button>
        <ErrorMessage message={errorMessage} />
      </form>
    </Dialog>
  )
}

const TeamSeats = ({
  workspaceId,
  plan,
  onChange,
}: {
  workspaceId: WorkspaceId
  plan: PlanBillingView
  onChange: (view: BillingView) => void
}) => {
  const [isEditing, setIsEditing] = useState(false)
  const seats = seatPlanOf(plan, plan.seatsAtRenewal)
  return (
    <>
      <SeatRow label="Available seats">
        <span className="min-w-6 text-right">{seats.available}</span>
        <TooltipProvider delayDuration={300}>
          <IconButton label="Change seats" icon={Pencil} isSmall onClick={() => setIsEditing(true)} />
        </TooltipProvider>
      </SeatRow>
      {isEditing && (
        <SeatsDialog
          workspaceId={workspaceId}
          plan={plan}
          seats={seats}
          onChange={onChange}
          onClose={() => setIsEditing(false)}
        />
      )}
    </>
  )
}

const PlanCard = ({
  name,
  terms,
  purpose,
  isCurrent,
  badge,
  details,
  choice,
}: {
  name: string
  terms: string
  purpose: string
  isCurrent: boolean
  badge: string | null
  details: ReactNode
  choice: { label: string; onChoose: () => void } | null
}) => {
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      aria-current={isCurrent || undefined}
      className={`relative flex flex-col gap-3 rounded-lg border bg-raised p-4 text-sm ${isCurrent ? 'border-accent ring-1 ring-accent' : 'border-line'} ${choice ? 'hover:bg-hover' : ''}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-subheading">
          {name}
        </h3>
        {badge && <span className="rounded-full bg-callout px-2 py-0.5 text-xs font-medium">{badge}</span>}
      </div>
      <div className="flex flex-col gap-1">
        <p className="font-medium">{terms}</p>
        <p className="text-muted">{purpose}</p>
      </div>
      {details && <div className="flex flex-col gap-1 border-t border-line pt-3">{details}</div>}
      {choice && (
        <>
          <span aria-hidden className="mt-auto text-xs font-medium text-muted">
            {choice.label}
          </span>
          <button
            type="button"
            aria-label={choice.label}
            className={`absolute inset-0 cursor-pointer rounded-lg ${focusRing}`}
            onClick={choice.onChoose}
          />
        </>
      )}
    </section>
  )
}

const UpgradeDialog = ({
  workspaceId,
  plan,
  onClose,
}: {
  workspaceId: WorkspaceId
  plan: PlanBillingView
  onClose: () => void
}) => {
  const commands = useBillingCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const [offer, setOffer] = useState<OfferName>(plan.offers[0]?.name ?? 'team-monthly')
  const labels = Object.fromEntries(
    plan.offers.map((each) => [each.name, each.interval === 'year' ? 'Yearly' : 'Monthly']),
  ) as Record<OfferName, string>
  const chosen = plan.offers.find((each) => each.name === offer)
  return (
    <Dialog label="Upgrade to Team" onClose={onClose}>
      {plan.offers.length > 1 && (
        <SegmentedChoice
          label="Billing period"
          name="team-offer"
          options={plan.offers.map((each) => each.name)}
          labels={labels}
          value={offer}
          onChange={setOffer}
        />
      )}
      <p className="text-sm text-muted">
        {chosen ? `${priceLabelOf(chosen)}, for ${seatsLabelOf(Math.max(plan.seatsInUse, 1))} to start. ` : ''}
        Starts with a 7-day trial if this workspace and your address have not had one.
      </p>
      <button
        type="button"
        data-initial-focus
        className={buttonClass}
        disabled={isPending}
        onClick={() => run(async () => location.assign((await commands.startCheckout({ workspaceId, offer })).url))}
      >
        Continue to payment
      </button>
      <ErrorMessage message={errorMessage} />
    </Dialog>
  )
}

const DowngradeDialog = ({ workspaceId, onClose }: { workspaceId: WorkspaceId; onClose: () => void }) => {
  const commands = useBillingCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  return (
    <Dialog label="Move to Starter" isWide onClose={onClose} closeLabel="Keep Team">
      <div role="alert" className={calloutClass}>
        <p>Canceling the subscription moves the workspace to Starter when it ends. {starterStopsText}</p>
      </div>
      <button
        type="button"
        className={ghostButtonClass}
        disabled={isPending}
        onClick={() => run(async () => location.assign((await commands.openBillingPortal({ workspaceId })).url))}
      >
        Cancel the subscription
      </button>
      <ErrorMessage message={errorMessage} />
    </Dialog>
  )
}

const EnterpriseDialog = ({ enterpriseUrl, onClose }: { enterpriseUrl: string; onClose: () => void }) => (
  <Dialog label="Contact us about Enterprise" onClose={onClose}>
    <p className="text-sm text-muted">
      Enterprise is priced with you. Write to us with the size of your team and what you need, and we will get back to
      you.
    </p>
    <a href={enterpriseUrl} data-initial-focus className={`${buttonClass} text-center`}>
      Write to us
    </a>
  </Dialog>
)

export const PlanCards = ({
  workspaceId,
  plan,
  enterpriseUrl,
  onChange,
}: {
  workspaceId: WorkspaceId
  plan: PlanBillingView
  enterpriseUrl: string | undefined
  onChange: (view: BillingView) => void
}) => {
  const [choice, setChoice] = useState<PlanChoice | null>(null)
  const current = plan.plan
  const status = currentPlanStatusOf(plan)
  const choiceOf = (label: string, next: PlanChoice) => ({ label, onChoose: () => setChoice(next) })
  const detailsOf = (availableSeats: ReactNode) => (
    <>
      {status && <p className="text-xs text-muted">{status}</p>}
      <SeatRow label="Used seats">{plan.seatsInUse}</SeatRow>
      {availableSeats}
    </>
  )
  const close = () => setChoice(null)
  return (
    <>
      <div className="grid gap-3 md:grid-cols-3">
        <PlanCard
          name="Starter"
          terms={`Free for up to ${starterMembers} members`}
          purpose={planPurposes.starter}
          isCurrent={current === 'starter'}
          badge={current === 'starter' ? 'Current plan' : null}
          details={
            current === 'starter' &&
            detailsOf(<SeatRow label="Available seats">{Math.max(starterMembers - plan.seatsInUse, 0)}</SeatRow>)
          }
          choice={isLiveTeam(plan) && plan.hasBillingAccount ? choiceOf('Move to Starter', 'downgrade') : null}
        />
        <PlanCard
          name="Team"
          terms={teamTermsOf(plan)}
          purpose={planPurposes.team}
          isCurrent={current === 'team'}
          badge={
            plan.status === 'trialing' && plan.trialEndsAt
              ? `Trial until ${dateLabelOf(plan.trialEndsAt)}`
              : current === 'team'
                ? 'Current plan'
                : null
          }
          details={
            current === 'team' &&
            detailsOf(isLiveTeam(plan) && <TeamSeats workspaceId={workspaceId} plan={plan} onChange={onChange} />)
          }
          choice={plan.offers.length > 0 ? choiceOf('Upgrade to Team', 'upgrade') : null}
        />
        <PlanCard
          name="Enterprise"
          terms={current === 'enterprise' ? 'Priced with you' : 'Priced with you, contact us'}
          purpose={planPurposes.enterprise}
          isCurrent={current === 'enterprise'}
          badge={current === 'enterprise' ? 'Current plan' : null}
          details={current === 'enterprise' && detailsOf(<SeatRow label="Available seats">Unlimited</SeatRow>)}
          choice={
            current !== 'enterprise' && enterpriseUrl ? choiceOf('Contact us about Enterprise', 'enterprise') : null
          }
        />
      </div>
      {choice === 'upgrade' && <UpgradeDialog workspaceId={workspaceId} plan={plan} onClose={close} />}
      {choice === 'downgrade' && <DowngradeDialog workspaceId={workspaceId} onClose={close} />}
      {choice === 'enterprise' && enterpriseUrl && <EnterpriseDialog enterpriseUrl={enterpriseUrl} onClose={close} />}
    </>
  )
}
