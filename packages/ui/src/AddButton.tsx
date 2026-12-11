import { Plus } from 'lucide-react'
import { focusRing } from './classes.ts'

const addButtonClass = `inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm font-medium text-ink hover:bg-hover pointer-coarse:min-h-11 ${focusRing}`

export const AddButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" className={addButtonClass} onClick={onClick}>
    <Plus aria-hidden className="size-4" />
    {label}
  </button>
)
