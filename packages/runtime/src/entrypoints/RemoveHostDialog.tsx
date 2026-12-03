import { Dialog, dangerButtonClass } from '@spyria/ui'
import { useState } from 'react'

export const RemoveHostDialog = ({
  label,
  subject,
  noun,
  remove,
  onClose,
}: {
  label: string
  subject?: string
  noun: 'host' | 'machine'
  remove: (deleteRuntimes: boolean) => Promise<unknown>
  onClose: () => void
}) => {
  const [isDeletingRuntimes, setIsDeletingRuntimes] = useState(false)
  return (
    <Dialog label={label} subject={subject} onClose={onClose}>
      <p className="text-sm text-muted">
        The {noun} is disconnected, its token stops working and its runtimes stop. Their files stay on the {noun} unless
        you delete them.
      </p>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={isDeletingRuntimes}
          onChange={(event) => setIsDeletingRuntimes(event.target.checked)}
        />
        Also delete its runtimes and the files in them
      </label>
      <p className="text-sm text-muted">If the {noun} is offline, they are deleted when it next starts.</p>
      <button
        type="button"
        className={dangerButtonClass}
        onClick={async () => {
          await remove(isDeletingRuntimes)
          onClose()
        }}
      >
        Remove
      </button>
    </Dialog>
  )
}
