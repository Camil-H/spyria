import { historyGraceDays, type WorkspaceId, type WorkspacePermission } from '@spyria/kernel'
import {
  buttonClass,
  cardClass,
  ErrorMessage,
  fieldClass,
  labelClass,
  PlanFeatureNotice,
  useGuardedAction,
} from '@spyria/ui'
import { type SubmitEvent, useState } from 'react'
import {
  type HistorySetting,
  historyChoices,
  historyLabelOf,
  isShorterPeriod,
  shorterPeriodWarningOf,
} from '../domain/history.ts'
import { useConversationCommands } from './providers.tsx'
import { useHistorySetting } from './useHistorySetting.ts'

const withoutLimit = 'without-limit'
const choiceValueOf = (days: number | null) => (days === null ? withoutLimit : String(days))
const daysOfChoice = (value: string) => (value === withoutLimit ? null : Number(value))

const PeriodForm = ({
  workspaceId,
  saved,
  onSaved,
}: {
  workspaceId: WorkspaceId
  saved: HistorySetting
  onSaved: (setting: HistorySetting) => void
}) => {
  const commands = useConversationCommands()
  const [choice, setChoice] = useState(choiceValueOf(saved.periodDays))
  const { errorMessage, isPending, run } = useGuardedAction()
  const chosenDays = daysOfChoice(choice)
  const save = (event: SubmitEvent) => {
    event.preventDefault()
    return run(async () => onSaved(await commands.saveHistoryPeriod({ workspaceId, periodDays: chosenDays })))
  }
  return (
    <form aria-label="History period" onSubmit={save} className="flex flex-wrap items-end gap-2">
      <label className={labelClass}>
        Keep messages
        <select className={fieldClass} value={choice} onChange={(event) => setChoice(event.target.value)}>
          {historyChoices.map(({ days, label }) => (
            <option key={choiceValueOf(days)} value={choiceValueOf(days)}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className={buttonClass} disabled={isPending || chosenDays === saved.periodDays}>
        Save
      </button>
      {chosenDays !== null && isShorterPeriod(chosenDays, saved.periodDays) && (
        <p role="note" className="basis-full text-sm text-muted">
          {shorterPeriodWarningOf(chosenDays)}
        </p>
      )}
      <div className="basis-full">
        <ErrorMessage message={errorMessage} />
      </div>
    </form>
  )
}

export const HistorySection = ({
  workspaceId,
  permissions,
}: {
  workspaceId: WorkspaceId
  permissions: readonly WorkspacePermission[]
}) => {
  const { setting, setSetting, loadError } = useHistorySetting(workspaceId)
  if (!setting) return loadError ? <ErrorMessage message={loadError} /> : <p className="text-sm text-muted">Loading…</p>
  return (
    <section aria-label="History" className={`${cardClass} flex flex-col gap-3 p-4`}>
      <p className="text-sm">Messages are kept {historyLabelOf(setting.periodDays)}.</p>
      <p className="text-sm text-muted">
        A message older than the period is hidden from every member and agent, and deleted {historyGraceDays} days later
        with its attachments. Chats stay, with their names and members.
      </p>
      {!setting.isChoosable && <PlanFeatureNotice plan="enterprise" limit="Choosing how long messages are kept:" />}
      {setting.isChoosable && permissions.includes('history.manage') && (
        <PeriodForm key={String(setting.periodDays)} workspaceId={workspaceId} saved={setting} onSaved={setSetting} />
      )}
    </section>
  )
}
