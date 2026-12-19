import type { RuntimeHostRow } from '@spyria/db'
import type { WorkspaceId } from '@spyria/kernel'
import {
  buttonClass,
  Dialog,
  dangerButtonClass,
  ErrorMessage,
  fieldClass,
  labelClass,
  SegmentedChoice,
  useGuardedAction,
} from '@spyria/ui'
import { type SubmitEvent, useEffect, useState } from 'react'
import {
  type CreatedHostHours,
  defaultIdleStopMinutes,
  idleStopMinuteChoices,
  type MachineSize,
  machineSizes,
} from '../domain/created-host.ts'
import type { CreatedHostChoices } from './commands.ts'
import { useRuntimeCommands } from './providers.tsx'

export const machineSizeLabels: Record<MachineSize, string> = { small: 'Small', medium: 'Medium', large: 'Large' }
const machineSizeHints: Record<MachineSize, string> = {
  small: 'About 6 chats at once',
  medium: 'About 14 chats at once',
  large: 'About 30 chats at once',
}
const keptOn = 'on'
const idleStopLabels: Record<string, string> = {
  30: 'Stop after 30 minutes',
  60: 'Stop after 1 hour',
  240: 'Stop after 4 hours',
  [keptOn]: 'Keep it on',
}
const idleStopValueOf = (idleStopMinutes: number | null) =>
  idleStopMinutes === null ? keptOn : String(idleStopMinutes)
const idleStopMinutesOf = (value: string) => (value === keptOn ? null : Number(value))

export const isCreatedHostRow = (host: RuntimeHostRow) => host.machineState != null

export const CreatedHostDialog = ({
  host,
  save,
  onClose,
}: {
  host?: RuntimeHostRow
  save: (choices: CreatedHostChoices & { name: string }) => Promise<unknown>
  onClose: () => void
}) => {
  const [name, setName] = useState(host?.name ?? '')
  const [size, setSize] = useState<MachineSize>(host?.machinePendingSize ?? host?.machineSize ?? 'small')
  const [idleStop, setIdleStop] = useState(
    idleStopValueOf(host ? (host.idleStopMinutes ?? null) : defaultIdleStopMinutes),
  )
  const { errorMessage, run } = useGuardedAction()
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    await run(async () => {
      await save({ name, size, idleStopMinutes: idleStopMinutesOf(idleStop) })
      onClose()
    })
  }
  return (
    <Dialog label={host ? 'Edit host' : 'Create a host'} subject={host?.name} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-3">
        {!host && (
          <p className="text-sm text-muted">
            Spyria creates a machine for this workspace in its cloud account. Its running hours are counted.
          </p>
        )}
        {!host && (
          <label className={labelClass}>
            Host name
            <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} />
          </label>
        )}
        <div className={labelClass}>
          Size
          <SegmentedChoice
            label="Size"
            name="machine-size"
            options={machineSizes}
            labels={machineSizeLabels}
            value={size}
            onChange={setSize}
          />
          <span className="text-sm text-muted">{machineSizeHints[size]}</span>
        </div>
        {host?.machineState === 'running' && size !== host.machineSize && (
          <p className="text-sm text-muted">The new size applies the next time the host starts.</p>
        )}
        <label className={labelClass}>
          When idle
          <select className={fieldClass} value={idleStop} onChange={(event) => setIdleStop(event.target.value)}>
            {[...idleStopMinuteChoices.map(String), keptOn].map((value) => (
              <option key={value} value={value}>
                {idleStopLabels[value]}
              </option>
            ))}
          </select>
        </label>
        <ErrorMessage message={errorMessage} />
        <button type="submit" className={buttonClass} disabled={name.trim() === ''}>
          {host ? 'Save' : 'Create'}
        </button>
      </form>
    </Dialog>
  )
}

export const RemoveCreatedHostDialog = ({
  host,
  remove,
  onClose,
}: {
  host: RuntimeHostRow
  remove: () => Promise<unknown>
  onClose: () => void
}) => {
  const { errorMessage, run } = useGuardedAction()
  return (
    <Dialog label="Remove runtime host" subject={host.name} onClose={onClose}>
      <p className="text-sm text-muted">
        Spyria deletes the machine, its runtimes and the files in them. This cannot be undone.
      </p>
      <ErrorMessage message={errorMessage} />
      <button
        type="button"
        className={dangerButtonClass}
        onClick={() =>
          run(async () => {
            await remove()
            onClose()
          })
        }
      >
        Remove
      </button>
    </Dialog>
  )
}

const hoursTextOf = (hours: CreatedHostHours) =>
  hours.length === 0
    ? 'none yet'
    : hours.map(({ size, hours }) => `${machineSizeLabels[size]} ${hours.toFixed(1)} h`).join(' · ')

export const MachineHours = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useRuntimeCommands()
  const [hours, setHours] = useState<CreatedHostHours>()
  useEffect(() => {
    let isCurrent = true
    commands.machineHours({ workspaceId }).then(
      (answer) => isCurrent && setHours(answer),
      () => undefined,
    )
    return () => {
      isCurrent = false
    }
  }, [commands, workspaceId])
  if (!hours) return null
  return <p className="text-sm text-muted">Machine hours this month: {hoursTextOf(hours)}</p>
}
