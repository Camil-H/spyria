import { planLimitsIn } from '@spyria/db'
import { useQuery } from '@spyria/db/react'
import type { WorkspaceId, WorkspacePermission } from '@spyria/kernel'
import {
  buttonClass,
  cardClass,
  ErrorMessage,
  failureMessageOf,
  fieldClass,
  focusRing,
  ghostButtonClass,
  LabelledSection,
  labelClass,
  PlanFeatureNotice,
  useGuardedAction,
} from '@spyria/ui'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { type SubmitEvent, useEffect, useState } from 'react'
import { type AuditEntry, auditGroups, retentionLabelOf } from '../domain/audit.ts'
import { listAuditPeople } from '../queries/list-audit-people.ts'
import { useUsageCommands } from './providers.tsx'

type Filters = { person: string; group: string; from: string; to: string }

const noFilters: Filters = { person: '', group: '', from: '', to: '' }
const dayMilliseconds = 24 * 3_600_000

const searchOf = ({ person, group, from, to }: Filters, cursor?: string) =>
  Object.fromEntries(
    Object.entries({
      person,
      group,
      from: from && new Date(`${from}T00:00:00`).toISOString(),
      to: to && new Date(new Date(`${to}T00:00:00`).getTime() + dayMilliseconds).toISOString(),
      cursor: cursor ?? '',
    }).filter(([, value]) => value !== ''),
  )

const RetentionForm = ({
  workspaceId,
  mayChange,
  isRetentionOnPlan,
  onSaved,
}: {
  workspaceId: WorkspaceId
  mayChange: boolean
  isRetentionOnPlan: boolean
  onSaved: () => void
}) => {
  const commands = useUsageCommands()
  const [savedDays, setSavedDays] = useState<number | null | undefined>(undefined)
  const [isForever, setIsForever] = useState(true)
  const [days, setDays] = useState('30')
  const [loadError, setLoadError] = useState<string | null>(null)
  const { errorMessage, isPending, run } = useGuardedAction()
  useEffect(() => {
    commands.readAuditRetention({ workspaceId }).then(
      (retentionDays) => {
        setSavedDays(retentionDays)
        setIsForever(retentionDays === null)
        if (retentionDays !== null) setDays(String(retentionDays))
      },
      (error: unknown) => setLoadError(failureMessageOf(error)),
    )
  }, [commands, workspaceId])
  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    if (
      await run(async () =>
        setSavedDays(
          await commands.saveAuditRetention({ workspaceId, retentionDays: isForever ? null : Number(days) }),
        ),
      )
    )
      onSaved()
  }
  if (savedDays === undefined)
    return loadError ? <ErrorMessage message={loadError} /> : <p className="text-sm text-muted">Loading…</p>
  if (!mayChange || !isRetentionOnPlan)
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted">Audit records are kept: {retentionLabelOf(savedDays)}</p>
        {mayChange && <PlanFeatureNotice plan="enterprise" limit="Choosing how long audit records are kept:" />}
        {mayChange && savedDays !== null && (
          <button
            type="button"
            className={`self-start ${ghostButtonClass}`}
            disabled={isPending}
            onClick={async () => {
              if (
                await run(async () =>
                  setSavedDays(await commands.saveAuditRetention({ workspaceId, retentionDays: null })),
                )
              )
                onSaved()
            }}
          >
            Keep audit records forever
          </button>
        )}
        <ErrorMessage message={errorMessage} />
      </div>
    )
  return (
    <form aria-label="Retention" onSubmit={save} className="flex flex-wrap items-end gap-2">
      <label className={labelClass}>
        Keep audit records
        <select
          className={fieldClass}
          value={isForever ? 'forever' : 'days'}
          onChange={(event) => setIsForever(event.target.value === 'forever')}
        >
          <option value="forever">Forever</option>
          <option value="days">For a number of days</option>
        </select>
      </label>
      {!isForever && (
        <label className={labelClass}>
          Days
          <input
            type="number"
            min={1}
            max={36500}
            className={`${fieldClass} w-24`}
            value={days}
            onChange={(event) => setDays(event.target.value)}
          />
        </label>
      )}
      <button type="submit" className={buttonClass} disabled={isPending}>
        Save
      </button>
      <p className="basis-full text-sm text-muted">Audit records are kept: {retentionLabelOf(savedDays)}</p>
      <div className="basis-full">
        <ErrorMessage message={errorMessage} />
      </div>
    </form>
  )
}

const recordColumnsClass =
  'grid grid-cols-[1rem_minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-0.5 md:grid-cols-[1rem_4.5rem_minmax(6rem,10rem)_minmax(0,1.3fr)_minmax(0,1fr)]'
const dayLabelOf = (at: string) =>
  new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
const timeLabelOf = (at: string) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

const AuditEntryItem = ({ entry, dayLabel }: { entry: AuditEntry; dayLabel?: string }) => {
  const [isOpen, setIsOpen] = useState(false)
  const Chevron = isOpen ? ChevronDown : ChevronRight
  return (
    <li className="flex flex-col border-t border-line text-sm first:border-t-0">
      {dayLabel && <h2 className="bg-app px-4 py-1.5 text-xs font-medium text-muted">{dayLabel}</h2>}
      <button
        type="button"
        aria-expanded={isOpen}
        className={`${recordColumnsClass} px-4 py-2 text-left hover:bg-hover ${focusRing}`}
        onClick={() => setIsOpen(!isOpen)}
      >
        <Chevron aria-hidden className="size-4 self-center text-muted max-md:row-span-3" />
        <time
          dateTime={entry.at}
          title={new Date(entry.at).toLocaleString()}
          className="text-muted tabular-nums max-md:col-start-3 max-md:row-start-1"
        >
          {timeLabelOf(entry.at)}
        </time>
        <span className="truncate font-medium max-md:col-start-2 max-md:row-start-1">{entry.person}</span>
        <span className="max-md:col-span-2 max-md:col-start-2 md:truncate">{entry.action}</span>
        <span className="truncate text-muted max-md:col-span-2 max-md:col-start-2">{entry.target}</span>
      </button>
      {isOpen && (
        <dl
          aria-label="Details"
          className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 pr-4 pb-3 pl-11 text-muted md:pl-32"
        >
          {entry.details.map(({ label, value }) => (
            <div key={label} className="contents">
              <dt>{label}</dt>
              <dd className="break-all text-ink">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  )
}

const AuditRecords = ({ entries }: { entries: readonly AuditEntry[] }) => (
  <div className={`${cardClass} overflow-x-auto`}>
    <div className="md:min-w-[40rem]">
      <div
        aria-hidden
        className={`${recordColumnsClass} border-b border-line px-4 py-2 text-xs font-medium text-muted max-md:hidden`}
      >
        <span />
        <span>Time</span>
        <span>Person</span>
        <span>Action</span>
        <span>Target</span>
      </div>
      <ul aria-label="Audit records" className="flex flex-col">
        {entries.map((entry, index) => {
          const dayLabel = dayLabelOf(entry.at)
          const previous = entries[index - 1]
          return (
            <AuditEntryItem
              key={entry.key}
              entry={entry}
              dayLabel={previous && dayLabelOf(previous.at) === dayLabel ? undefined : dayLabel}
            />
          )
        })}
      </ul>
    </div>
  </div>
)

export const AuditLogSection = ({
  workspaceId,
  permissions,
}: {
  workspaceId: WorkspaceId
  permissions: readonly WorkspacePermission[]
}) => {
  const commands = useUsageCommands()
  const people = useQuery(listAuditPeople, workspaceId)
  const planLimits = useQuery(planLimitsIn, workspaceId)
  const [filters, setFilters] = useState(noFilters)
  const [entries, setEntries] = useState<readonly AuditEntry[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const { errorMessage, isPending, run } = useGuardedAction()
  useEffect(() => {
    let isCurrent = true
    commands.readAuditPage({ workspaceId, search: searchOf(filters) }).then(
      (page) => {
        if (!isCurrent) return
        setEntries(page.entries)
        setNextCursor(page.nextCursor)
        setLoadError(null)
      },
      (error: unknown) => isCurrent && setLoadError(failureMessageOf(error)),
    )
    return () => {
      isCurrent = false
    }
  }, [commands, workspaceId, filters])
  const loadMore = (cursor: string) =>
    run(async () => {
      const page = await commands.readAuditPage({ workspaceId, search: searchOf(filters, cursor) })
      setEntries([...(entries ?? []), ...page.entries])
      setNextCursor(page.nextCursor)
    })
  const exportCsv = () =>
    run(async () => {
      const link = document.createElement('a')
      link.href = URL.createObjectURL(await commands.exportAuditCsv({ workspaceId, search: searchOf(filters) }))
      link.download = 'audit-log.csv'
      link.click()
      URL.revokeObjectURL(link.href)
    })
  const filterField = (name: keyof Filters) => ({
    className: fieldClass,
    value: filters[name],
    onChange: (event: { target: { value: string } }) => setFilters({ ...filters, [name]: event.target.value }),
  })
  return (
    <section aria-label="Audit log" className="flex flex-col gap-4">
      <LabelledSection title="Retention" titleClass="text-sm font-medium" className="mb-4 flex flex-col gap-3">
        <div className={`${cardClass} p-4`}>
          <RetentionForm
            workspaceId={workspaceId}
            mayChange={permissions.includes('audit.manage')}
            isRetentionOnPlan={planLimits.auditRetention}
            onSaved={() => setFilters({ ...filters })}
          />
        </div>
      </LabelledSection>
      <fieldset aria-label="Filters" className="flex flex-wrap items-end gap-3">
        <label className={labelClass}>
          Person
          <select {...filterField('person')}>
            <option value="">Everyone</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </label>
        <label className={labelClass}>
          Type
          <select {...filterField('group')}>
            <option value="">All types</option>
            {auditGroups.map((group) => (
              <option key={group} value={group}>
                {group}
              </option>
            ))}
          </select>
        </label>
        <label className={labelClass}>
          From
          <input type="date" {...filterField('from')} />
        </label>
        <label className={labelClass}>
          To
          <input type="date" {...filterField('to')} />
        </label>
        <button
          type="button"
          className={`ml-auto ${ghostButtonClass}`}
          disabled={isPending || !planLimits.auditExport}
          onClick={exportCsv}
        >
          Export CSV
        </button>
      </fieldset>
      {!planLimits.auditExport && <PlanFeatureNotice plan="enterprise" limit="Exporting the audit log:" />}
      <ErrorMessage message={errorMessage ?? loadError} />
      {entries === null ? (
        !loadError && <p className="text-sm text-muted">Loading…</p>
      ) : entries.length === 0 ? (
        <p className={`${cardClass} px-4 py-6 text-center text-sm text-muted`}>No audit records</p>
      ) : (
        <AuditRecords entries={entries} />
      )}
      {nextCursor && (
        <button
          type="button"
          className={`self-start ${ghostButtonClass}`}
          disabled={isPending}
          onClick={() => loadMore(nextCursor)}
        >
          Load more
        </button>
      )}
    </section>
  )
}
