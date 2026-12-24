import type { WorkspaceId } from '@spyria/kernel'
import {
  cardClass,
  ErrorMessage,
  fieldClass,
  ghostButtonClass,
  LabelledSection,
  rowListClass,
  SettingRow,
  useGuardedAction,
  useNotifiedRun,
} from '@spyria/ui'
import { useState } from 'react'
import type { BillingView } from '../domain/billing-view.ts'
import type { HostSize } from '../domain/plans.ts'
import type { RuntimeLimit, RuntimeMonth, RuntimeSizeMonth } from '../domain/runtime-hours.ts'
import { costLabelOf, daysLabelOf, hoursLabelOf, majorUnitsOf, minorUnitsOf, smallestAmountOf } from './format.ts'
import { useBillingCommands } from './providers.tsx'

const sizeTitles: Record<HostSize, string> = { small: 'Small hosts', medium: 'Medium hosts', large: 'Large hosts' }

const howItWorksOf = (month: RuntimeMonth) =>
  month.isTrial
    ? `The trial includes ${daysLabelOf(month.trialDays)} of each size's monthly hours, shared by the workspace, with no extra hours. Once a size's hours are used, its hosts wait for the first paid month.`
    : "Team includes hours of each size of host each month, shared by the workspace. Extra hours are billed monthly, up to the limit below; once a size's hours and the limit are used, its hosts stop."

const SizeCard = ({ month, size }: { month: RuntimeMonth; size: RuntimeSizeMonth }) => (
  <section aria-label={sizeTitles[size.size]} className={`${cardClass} flex flex-col gap-1 p-4 text-sm`}>
    <h3 className="font-medium">{sizeTitles[size.size]}</h3>
    <p className="text-heading">{hoursLabelOf(size.usedSeconds)}</p>
    <p className="text-xs text-muted">
      used of {hoursLabelOf(size.allowanceSeconds)} included {month.isTrial ? 'in the trial' : 'this month'}
    </p>
    {size.extraSeconds > 0 && (
      <p className="text-xs text-muted">
        {hoursLabelOf(size.extraSeconds)} extra, {costLabelOf(size.extraCost, month.currency)} so far
      </p>
    )}
  </section>
)

const savedLimitAmountOf = ({ limit, defaultLimit }: RuntimeMonth) =>
  limit.kind === 'none' ? null : limit.kind === 'amount' ? limit.amount : defaultLimit

const limitDescriptionOf = (month: RuntimeMonth) => {
  const spent = `Extra hours cost ${costLabelOf(month.extraCost, month.currency)} so far this month`
  const savedLimitAmount = savedLimitAmountOf(month)
  if (savedLimitAmount === null) return `${spent}, with no limit.`
  const limit = costLabelOf(savedLimitAmount, month.currency)
  return month.limit.kind === 'default'
    ? `${spent}, of a limit of ${limit}: by default, the price of the month's included hours.`
    : `${spent}, of a limit of ${limit}.`
}

const LimitForm = ({
  workspaceId,
  month,
  onChange,
}: {
  workspaceId: WorkspaceId
  month: RuntimeMonth
  onChange: (view: BillingView) => void
}) => {
  const commands = useBillingCommands()
  const [amount, setAmount] = useState(
    String(majorUnitsOf(savedLimitAmountOf(month) ?? month.defaultLimit, month.currency)),
  )
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  const save = (limit: RuntimeLimit, done: string) =>
    run(async () => onChange(await commands.setRuntimeLimit({ workspaceId, limit })), done)
  return (
    <form
      aria-label="Monthly limit on extra hours"
      className="flex flex-col gap-1"
      onSubmit={(event) => {
        event.preventDefault()
        void save({ kind: 'amount', amount: minorUnitsOf(amount, month.currency) }, 'Limit on extra hours saved')
      }}
    >
      <span className="flex flex-wrap items-center gap-2">
        <input
          type="number"
          required
          min={0}
          step={smallestAmountOf(month.currency)}
          aria-label={`Limit in ${month.currency.toUpperCase()}`}
          className={`${fieldClass} w-28`}
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
        />
        <button type="submit" className={ghostButtonClass} disabled={isPending}>
          Save
        </button>
        {month.limit.kind !== 'default' && (
          <button
            type="button"
            className={ghostButtonClass}
            disabled={isPending}
            onClick={() => save({ kind: 'default' }, 'Limit on extra hours back to the default')}
          >
            Use the default
          </button>
        )}
        {month.limit.kind !== 'none' && (
          <button
            type="button"
            className={ghostButtonClass}
            disabled={isPending}
            onClick={() => save({ kind: 'none' }, 'Limit on extra hours removed')}
          >
            Remove the limit
          </button>
        )}
      </span>
      <ErrorMessage message={errorMessage} />
    </form>
  )
}

export const RuntimeHoursSection = ({
  workspaceId,
  month,
  onChange,
}: {
  workspaceId: WorkspaceId
  month: RuntimeMonth
  onChange: (view: BillingView) => void
}) => (
  <LabelledSection title="Runtime usage">
    <p className="-mt-1 text-sm text-muted">{howItWorksOf(month)}</p>
    <div className="grid gap-3 md:grid-cols-3">
      {month.sizes.map((size) => (
        <SizeCard key={size.size} month={month} size={size} />
      ))}
    </div>
    {!month.isTrial && (
      <div className={rowListClass}>
        <SettingRow title="Monthly limit on extra hours" description={limitDescriptionOf(month)}>
          <LimitForm workspaceId={workspaceId} month={month} onChange={onChange} />
        </SettingRow>
        {month.isExtraPaused && (
          <SettingRow
            title="Extra hours paused"
            description="The last invoice of extra hours is not paid. Until it is, each size stops at its included hours, whatever the limit."
          />
        )}
      </div>
    )}
  </LabelledSection>
)
