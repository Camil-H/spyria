import type { WorkspaceId } from '@spyria/kernel'
import {
  calloutClass,
  cardClass,
  ErrorMessage,
  failureMessageOf,
  fieldClass,
  formatCost,
  ghostButtonClass,
  LabelledSection,
  useGuardedAction,
} from '@spyria/ui'
import { useEffect, useState } from 'react'
import {
  type BudgetLimits,
  type BudgetOverview,
  type BudgetPeriod,
  budgetPeriods,
  periodAdjectiveOf,
  periodTitleOf,
  type RoleBudget,
  roleTotalOf,
  workspaceTotalsOf,
} from '../domain/budgets.ts'
import { InvalidBudget } from '../domain/errors.ts'
import { formatDollars, groupedDollarsOf, typedDollarsOf } from './format.ts'
import { useUsageCommands } from './providers.tsx'

type DollarsByPeriod = Readonly<Record<BudgetPeriod, string>>

const cellClass = 'px-2 py-1.5'
const budgetRowClass =
  'border-t border-line max-md:grid max-md:grid-cols-3 max-md:gap-y-1 max-md:py-2 max-md:first:border-t-0'
const nameCellClass = `${cellClass} text-left max-md:col-span-2`
const memberCountLabelOf = (count: number) => `${count} ${count === 1 ? 'member' : 'members'}`
const limitLabelOf = (limitMicros: number | null) => (limitMicros === null ? 'No limit' : formatCost(limitMicros))
const dollarsOf = (limits: BudgetLimits) =>
  Object.fromEntries(
    budgetPeriods.map((period) => [
      period,
      limits[period] === null ? '' : formatDollars((limits[period] ?? 0) / 1_000_000),
    ]),
  ) as DollarsByPeriod
const dollarAmountOf = (dollars: string) => {
  if (dollars.trim() === '') return null
  const amount = typedDollarsOf(dollars)
  if (amount === null) throw new InvalidBudget()
  return amount
}
const dollarAmountsOf = (dollars: DollarsByPeriod) =>
  Object.fromEntries(budgetPeriods.map((period) => [period, dollarAmountOf(dollars[period])])) as Readonly<
    Record<BudgetPeriod, number | null>
  >
const limitsKeyOf = (role: RoleBudget) => [role.roleId, ...budgetPeriods.map((period) => role.limits[period])].join('/')

const narrowLabelClass =
  'max-md:before:text-xs max-md:before:font-normal max-md:before:text-muted max-md:before:content-[attr(data-label)]'
const memberCountCellClass = `${cellClass} text-right max-md:flex max-md:flex-col max-md:items-end ${narrowLabelClass}`
const budgetLabelOf = (period: BudgetPeriod) => `${periodTitleOf(period)} ($)`

const RoleTotal = ({ limitMicros, memberCount }: { limitMicros: number | null; memberCount: number }) => (
  <p className="text-xs text-muted">
    {limitMicros === null
      ? 'No limit'
      : `${formatCost(limitMicros)} × ${memberCountLabelOf(memberCount)} = ${formatCost(roleTotalOf(limitMicros, memberCount) ?? 0)}`}
  </p>
)

const RoleBudgetRow = ({
  role,
  onSave,
}: {
  role: RoleBudget
  onSave: (dollars: Readonly<Record<BudgetPeriod, number | null>>) => Promise<unknown>
}) => {
  const [dollars, setDollars] = useState(() => dollarsOf(role.limits))
  const { errorMessage, isPending, run } = useGuardedAction()
  const save = () => run(() => onSave(dollarAmountsOf(dollars)))
  return (
    <tr className={`${budgetRowClass} align-top`}>
      <th scope="row" className={`${nameCellClass} font-normal max-md:font-medium`}>
        {role.name}
      </th>
      <td data-label="Members" className={memberCountCellClass}>
        {role.memberCount}
      </td>
      {budgetPeriods.map((period) => (
        <td key={period} className={cellClass}>
          <div
            data-label={budgetLabelOf(period)}
            className={`flex flex-col items-end gap-1 max-md:items-stretch ${narrowLabelClass}`}
          >
            <input
              inputMode="decimal"
              placeholder="No limit"
              aria-label={`${periodTitleOf(period)} budget per member of ${role.name}`}
              className={`${fieldClass} w-28 text-right tabular-nums max-md:w-full`}
              value={dollars[period]}
              onChange={(event) => setDollars({ ...dollars, [period]: event.target.value })}
              onBlur={() => setDollars({ ...dollars, [period]: groupedDollarsOf(dollars[period]) })}
              onKeyDown={(event) => event.key === 'Enter' && save()}
            />
            <RoleTotal limitMicros={role.limits[period]} memberCount={role.memberCount} />
          </div>
        </td>
      ))}
      <td className={`${cellClass} max-md:col-span-3`}>
        <div className="flex justify-end">
          <button
            type="button"
            className={ghostButtonClass}
            disabled={isPending}
            aria-label={`Save the budgets of ${role.name}`}
            onClick={save}
          >
            Save
          </button>
        </div>
        <ErrorMessage message={errorMessage} />
      </td>
    </tr>
  )
}

const WorkspaceTotalRow = ({ roles }: { roles: readonly RoleBudget[] }) => {
  const totals = workspaceTotalsOf(roles)
  return (
    <tr className={`${budgetRowClass} font-medium`}>
      <th scope="row" className={`${nameCellClass} font-medium`}>
        Workspace total
      </th>
      <td data-label="Members" className={memberCountCellClass}>
        {roles.reduce((count, role) => count + role.memberCount, 0)}
      </td>
      {budgetPeriods.map((period) => (
        <td
          key={period}
          data-label={budgetLabelOf(period)}
          className={`${cellClass} text-right max-md:flex max-md:flex-col max-md:text-left ${narrowLabelClass}`}
        >
          {limitLabelOf(totals[period])}
        </td>
      ))}
      <td className={`${cellClass} max-md:hidden`} />
    </tr>
  )
}

const OverAlertLine = ({ overview }: { overview: BudgetOverview }) =>
  overview.overAlertLine.length > 0 && (
    <LabelledSection
      title="Over 80% of their budget"
      titleClass="text-sm font-medium"
      className={`${calloutClass} flex flex-col gap-1`}
    >
      <ul className="flex flex-col gap-1">
        {overview.overAlertLine.map((member) => (
          <li key={`${member.memberId}/${member.period}`}>
            {member.name} · {periodAdjectiveOf(member.period)} · {formatCost(member.spentMicros)} of{' '}
            {formatCost(member.limitMicros ?? 0)} ({member.percent}%)
          </li>
        ))}
      </ul>
    </LabelledSection>
  )

export const BudgetsSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useUsageCommands()
  const [overview, setOverview] = useState<BudgetOverview | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  useEffect(() => {
    commands.readBudgets({ workspaceId }).then(setOverview, (error: unknown) => setLoadError(failureMessageOf(error)))
  }, [commands, workspaceId])
  const saveOf = (roleId: string) => async (dollars: Readonly<Record<BudgetPeriod, number | null>>) =>
    setOverview(await commands.saveRoleBudget({ workspaceId, roleId, dollars }))
  return (
    <section aria-label="AI budgets" className="flex flex-col gap-3">
      <p className="text-sm text-muted">
        A role's budget is per member, not shared by the members who hold it, in dollars per UTC day, week (from Monday)
        and month. At 100%, a member's prompts are refused until the period ends. Leave empty for no limit.
      </p>
      {overview === null ? (
        loadError ? (
          <ErrorMessage message={loadError} />
        ) : (
          <p className="text-sm text-muted">Loading…</p>
        )
      ) : (
        <>
          <OverAlertLine overview={overview} />
          <div className={`${cardClass} overflow-x-auto px-2 py-1`}>
            <table aria-label="AI budgets per role" className="w-full text-sm max-md:block">
              <thead className="text-xs text-muted max-md:hidden">
                <tr>
                  <th scope="col" className={`${cellClass} text-left font-medium`}>
                    Role
                  </th>
                  <th scope="col" className={`${cellClass} text-right font-medium`}>
                    Members
                  </th>
                  {budgetPeriods.map((period) => (
                    <th key={period} scope="col" className={`${cellClass} text-right font-medium`}>
                      {periodTitleOf(period)} per member ($)
                    </th>
                  ))}
                  <th scope="col" className={cellClass}>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="max-md:block">
                {overview.roles.map((role) => (
                  <RoleBudgetRow key={limitsKeyOf(role)} role={role} onSave={saveOf(role.roleId)} />
                ))}
              </tbody>
              <tfoot className="max-md:block">
                <WorkspaceTotalRow roles={overview.roles} />
              </tfoot>
            </table>
          </div>
        </>
      )}
    </section>
  )
}
