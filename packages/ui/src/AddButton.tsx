import { Plus } from 'lucide-react'
import { focusRing } from './classes.ts'

const addButtonClass = `inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm font-medium text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent pointer-coarse:min-h-11 ${focusRing}`

export const AddButton = ({
  label,
  onClick,
  isDisabled = false,
}: {
  label: string
  onClick: () => void
  isDisabled?: boolean
}) => (
  <button type="button" className={addButtonClass} disabled={isDisabled} onClick={onClick}>
    <Plus aria-hidden className="size-4" />
    {label}
  </button>
)
