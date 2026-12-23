import {
  buttonClass,
  Dialog,
  ErrorMessage,
  fieldClass,
  labelClass,
  SegmentedChoice,
  useGuardedAction,
} from '@spyria/ui'
import { type SubmitEvent, useState } from 'react'
import { CreatedHostFields, useCreatedHostChoices } from './CreatedHostDialogs.tsx'
import type { CreatedHostChoices } from './commands.ts'

const hostPlaces = ['hosted', 'ownMachine'] as const
type HostPlace = (typeof hostPlaces)[number]
const hostPlaceLabels: Record<HostPlace, string> = { hosted: 'Hosted by Spyria', ownMachine: 'On your own machine' }
const hostPlaceHints: Record<HostPlace, string> = {
  hosted: 'Spyria creates a machine for this workspace in its cloud account. Its running hours are counted.',
  ownMachine: 'You run one command on a machine with Docker, and it connects to Spyria.',
}

export const AddHostDialog = ({
  add,
  create,
  onClose,
}: {
  add: (name: string) => Promise<void>
  create?: (choices: CreatedHostChoices & { name: string }) => Promise<unknown>
  onClose: () => void
}) => {
  const [name, setName] = useState('')
  const [place, setPlace] = useState<HostPlace>(create ? 'hosted' : 'ownMachine')
  const createdHost = useCreatedHostChoices()
  const { errorMessage, run } = useGuardedAction()
  const isHosted = create !== undefined && place === 'hosted'
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    await run(async () => {
      if (!isHosted) return add(name)
      await create({ name, ...createdHost.choices })
      onClose()
    })
  }
  return (
    <Dialog label="Add runtime host" onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-3">
        {create && (
          <>
            <SegmentedChoice
              label="Where it runs"
              name="host-place"
              options={hostPlaces}
              labels={hostPlaceLabels}
              value={place}
              onChange={setPlace}
            />
            <p className="text-sm text-muted">{hostPlaceHints[place]}</p>
          </>
        )}
        <label className={labelClass}>
          Host name
          <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        {isHosted && <CreatedHostFields choices={createdHost} />}
        <ErrorMessage message={errorMessage} />
        <button type="submit" className={buttonClass} disabled={name.trim() === ''}>
          {isHosted ? 'Create' : 'Add'}
        </button>
      </form>
    </Dialog>
  )
}
