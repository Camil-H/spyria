import { planLimitsOn, type WorkspaceId } from '@spyria/kernel'
import {
  buttonClass,
  calloutClass,
  Dialog,
  ErrorMessage,
  ghostButtonClass,
  SegmentedChoice,
  smallGhostButtonClass,
  useGuardedAction,
  useNotifiedRun,
} from '@spyria/ui'
import { type ReactNode, useId, useState } from 'react'
import type { BillingView, PlanBillingView } from '../domain/billing-view.ts'
import type { OfferName } from '../domain/offers.ts'
import type { WorkspacePlanName } from '../domain/plans.ts'
import { type SeatStep, seatControlsOf } from '../domain/seats.ts'
import { costLabelOf, dateLabelOf, priceLabelOf, seatsLabelOf, starterStopsText } from './format.ts'
import { useBillingCommands } from './providers.tsx'

type PlanChoice = 'upgrade' | 'downgrade' | 'enterprise'

const starterMembers = planLimitsOn('starter').members ?? 0

const planSummaries: Record<WorkspacePlanName, string> = {
  starter: "Up to 5 members, 5 tool servers and the built-in roles, with agents on members' own machines.",
  team: 'Unlimited members and guests, runtime hours for agents, custom roles and unlimited history.',
  enterprise: 'Everything in Team, plus SCIM, audit log export, admin controls and a dedicated install.',
}

const isLiveTeam = (plan: PlanBillingView) => plan.plan === 'team' && plan.status !== 'canceled'

const teamPriceOf = (plan: PlanBillingView) => {
  const monthly = plan.offers.find((offer) => offer.interval === 'month')
  const yearly = plan.offers.find((offer) => offer.interval === 'year')
  if (monthly)
    return {
      price: costLabelOf(monthly.unitAmount, monthly.currency),
      terms: yearly
        ? `A seat a month, or ${costLabelOf(yearly.unitAmount, yearly.currency)} a seat a year`
        : 'A seat a month',
    }
  if (plan.plan === 'team' && plan.interval)
    return { price: 'Team', terms: plan.interval === 'year' ? 'Billed yearly' : 'Billed monthly' }
  return { price: 'Per seat', terms: 'Billed monthly or yearly' }
}

const currentPlanDescriptionOf = (plan: PlanBillingView) => {
  if (plan.plan === 'enterprise') return 'Set by the operator of this Spyria'
  if (plan.plan === 'starter') return planSummaries.starter
  if (plan.status === 'trialing' && plan.trialEndsAt)
    return `Trial until ${dateLabelOf(plan.trialEndsAt)}, then the card is charged`
  if (plan.status === 'canceled') return 'The subscription ended'
  return plan.currentPeriodEnd ? `Renews on ${dateLabelOf(plan.currentPeriodEnd)}` : 'Active'
}

const SeatRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <dl className="flex min-h-8 items-center justify-between gap-2">
    <dt className="text-muted">{label}</dt>
    <dd className="flex items-center gap-2 font-medium">{children}</dd>
  </dl>
)

const seatsHintOf = (endingAtRenewal: number, renewal: string) => {
  const ending = endingAtRenewal > 0 ? `${endingAtRenewal} of them end at the next renewal${renewal}. ` : ''
  return `${ending}+ buys a seat, charged from today. − ends a free seat at the next renewal.`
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
  const commands = useBillingCommands()
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  const controls = seatControlsOf(plan, plan.seatsAtRenewal)
  const take = (step: SeatStep, done: string) =>
    run(
      async () =>
        onChange(
          step.kind === 'buy'
            ? await commands.buySeats({ workspaceId, seats: 1 })
            : await commands.setSeatsAtRenewal({ workspaceId, seats: step.seatsAtRenewal }),
        ),
      done,
    )
  const renewal = plan.currentPeriodEnd ? ` on ${dateLabelOf(plan.currentPeriodEnd)}` : ''
  return (
    <>
      <SeatRow label="Available seats">
        <button
          type="button"
          aria-label="Remove a seat"
          className={`${smallGhostButtonClass} w-8`}
          disabled={isPending || !controls.remove}
          onClick={() => controls.remove && take(controls.remove, 'A free seat ends at the next renewal')}
        >
          −
        </button>
        <span className="min-w-6 text-center">{controls.available}</span>
        <button
          type="button"
          aria-label={controls.add.kind === 'buy' ? 'Buy a seat' : 'Keep a seat at renewal'}
          className={`${smallGhostButtonClass} w-8`}
          disabled={isPending}
          onClick={() =>
            take(controls.add, controls.add.kind === 'buy' ? 'A seat was bought' : 'The seat is kept at renewal')
          }
        >
          +
        </button>
      </SeatRow>
      <p className="text-xs text-muted">{seatsHintOf(controls.endingAtRenewal, renewal)}</p>
      <ErrorMessage message={errorMessage} />
    </>
  )
}

const PlanCard = ({
  name,
  price,
  terms,
  description,
  isCurrent,
  badge,
  seats,
  action,
}: {
  name: string
  price: string
  terms: string
  description: string
  isCurrent: boolean
  badge: string | null
  seats: ReactNode
  action: ReactNode
}) => {
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      aria-current={isCurrent || undefined}
      className={`flex flex-col gap-3 rounded-lg border bg-raised p-4 text-sm ${isCurrent ? 'border-accent ring-1 ring-accent' : 'border-line'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-subheading">
          {name}
        </h3>
        {badge && <span className="rounded-full bg-callout px-2 py-0.5 text-xs font-medium">{badge}</span>}
      </div>
      <div>
        <p className="text-heading">{price}</p>
        <p className="text-xs text-muted">{terms}</p>
      </div>
      <p className="text-muted">{description}</p>
      <div className="flex flex-col gap-1 border-t border-line pt-3">{seats}</div>
      {action && <div className="mt-auto pt-1">{action}</div>}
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
    <Dialog label="Move to the free plan" isWide onClose={onClose} closeLabel="Keep Team">
      <div role="alert" className={calloutClass}>
        <p>Canceling the subscription moves the workspace to the free plan when it ends. {starterStopsText}</p>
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
  const isTeamLive = isLiveTeam(plan)
  const usedSeats = <SeatRow label="Used seats">{plan.seatsInUse}</SeatRow>
  const unlimitedSeats = <SeatRow label="Available seats">Unlimited</SeatRow>
  const choiceButton = (label: string, next: PlanChoice) => (
    <button type="button" className={`${ghostButtonClass} w-full`} onClick={() => setChoice(next)}>
      {label}
    </button>
  )
  const teamPrice = teamPriceOf(plan)
  const close = () => setChoice(null)
  return (
    <>
      <div className="grid gap-3 md:grid-cols-3">
        <PlanCard
          name="Free"
          price="Free"
          terms={`For up to ${starterMembers} members`}
          description={current === 'starter' ? currentPlanDescriptionOf(plan) : planSummaries.starter}
          isCurrent={current === 'starter'}
          badge={current === 'starter' ? 'Current plan' : null}
          seats={
            <>
              {usedSeats}
              <SeatRow label="Available seats">{Math.max(starterMembers - plan.seatsInUse, 0)}</SeatRow>
            </>
          }
          action={isTeamLive && plan.hasBillingAccount && choiceButton('Move to the free plan', 'downgrade')}
        />
        <PlanCard
          name="Team"
          price={teamPrice.price}
          terms={teamPrice.terms}
          description={current === 'team' ? currentPlanDescriptionOf(plan) : planSummaries.team}
          isCurrent={current === 'team'}
          badge={
            plan.status === 'trialing' && plan.trialEndsAt
              ? `Trial until ${dateLabelOf(plan.trialEndsAt)}`
              : current === 'team'
                ? 'Current plan'
                : null
          }
          seats={
            <>
              {usedSeats}
              {isTeamLive ? <TeamSeats workspaceId={workspaceId} plan={plan} onChange={onChange} /> : unlimitedSeats}
            </>
          }
          action={plan.offers.length > 0 && choiceButton('Upgrade to Team', 'upgrade')}
        />
        <PlanCard
          name="Enterprise"
          price={current === 'enterprise' ? 'Custom' : 'Contact us'}
          terms="Priced with you"
          description={current === 'enterprise' ? currentPlanDescriptionOf(plan) : planSummaries.enterprise}
          isCurrent={current === 'enterprise'}
          badge={current === 'enterprise' ? 'Current plan' : null}
          seats={
            <>
              {usedSeats}
              {unlimitedSeats}
            </>
          }
          action={
            current !== 'enterprise' && enterpriseUrl && choiceButton('Contact us about Enterprise', 'enterprise')
          }
        />
      </div>
      {choice === 'upgrade' && <UpgradeDialog workspaceId={workspaceId} plan={plan} onClose={close} />}
      {choice === 'downgrade' && <DowngradeDialog workspaceId={workspaceId} onClose={close} />}
      {choice === 'enterprise' && enterpriseUrl && <EnterpriseDialog enterpriseUrl={enterpriseUrl} onClose={close} />}
    </>
  )
}
