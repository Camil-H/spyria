import {
  Content as TooltipContent,
  Portal as TooltipPortal,
  Root as TooltipRoot,
  Trigger as TooltipTrigger,
} from '@radix-ui/react-tooltip'
import {
  buttonClass,
  Dialog,
  ErrorMessage,
  fieldClass,
  focusRing,
  iconButtonClass,
  labelClass,
  SegmentedChoice,
  Spinner,
  tooltipClass,
  useGuardedAction,
} from '@spyria/ui'
import { GitFork } from 'lucide-react'
import { type SubmitEvent, useState } from 'react'

export type ForkAction = {
  branch: string | null
  listForkableBranches: () => Promise<string[]>
  fork: (workingBranch: string | null) => Promise<unknown>
}

type BranchChoice = 'new' | 'current' | 'other'

const forkLabel = 'Fork into my session'
const branchQuestion = 'Which branch does your fork work on?'
const chipClass = `flex w-fit items-center gap-1 rounded-full border border-line px-2 py-0.5 text-xs text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60 ${focusRing}`

const ForkDialog = ({
  action: { branch, listForkableBranches, fork },
  onClose,
}: {
  action: ForkAction
  onClose: () => void
}) => {
  const { errorMessage, isPending, run } = useGuardedAction()
  const [choice, setChoice] = useState<BranchChoice>('new')
  const [branches, setBranches] = useState<string[]>()
  const [chosenBranch, setChosenBranch] = useState('')
  const [listingFailure, setListingFailure] = useState<string | null>(null)
  const choose = (chosen: BranchChoice) => {
    setChoice(chosen)
    if (chosen !== 'other' || branches) return
    listForkableBranches().then(
      (usable) => {
        const otherBranches = usable.filter((name) => name !== branch)
        setBranches(otherBranches)
        setChosenBranch(otherBranches[0] ?? '')
      },
      (error: Error) => {
        setBranches([])
        setListingFailure(error.message)
      },
    )
  }
  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    const workingBranchOf = { new: null, current: branch, other: chosenBranch }
    run(() => fork(workingBranchOf[choice]))
  }
  const branchHintOf = { new: `Starts from ${branch}`, current: `Works on ${branch}`, other: null }
  const isOther = choice === 'other'
  return (
    <Dialog label={forkLabel} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <p aria-hidden className="text-sm text-muted">
            {branchQuestion}
          </p>
          <SegmentedChoice
            label={branchQuestion}
            name="fork-branch"
            options={['new', 'current', 'other'] as const}
            labels={{ new: 'New branch', current: 'Current branch', other: 'Other branch' }}
            value={choice}
            onChange={choose}
          />
          {branchHintOf[choice] && <p className="text-xs break-all text-muted">{branchHintOf[choice]}</p>}
        </div>
        {isOther && (
          <label className={labelClass}>
            Branch
            <select
              className={fieldClass}
              value={chosenBranch}
              disabled={!branches || branches.length === 0}
              onChange={(event) => setChosenBranch(event.target.value)}
            >
              {!branches && <option value="">Loading…</option>}
              {branches?.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        <ErrorMessage message={errorMessage ?? (isOther ? listingFailure : null)} />
        <button type="submit" className={buttonClass} disabled={isPending || (isOther && !chosenBranch)}>
          {isPending ? 'Forking…' : 'Fork'}
        </button>
      </form>
    </Dialog>
  )
}

export const ForkButton = ({ action, isIcon = false }: { action: ForkAction; isIcon?: boolean }) => {
  const { errorMessage, isPending, run } = useGuardedAction()
  const [isChoosingBranch, setIsChoosingBranch] = useState(false)
  const label = isPending ? 'Forking…' : forkLabel
  const button = (
    <button
      type="button"
      aria-label={isIcon ? label : undefined}
      disabled={isPending}
      onClick={() => (action.branch === null ? run(() => action.fork(null)) : setIsChoosingBranch(true))}
      className={isIcon ? `${iconButtonClass} disabled:cursor-not-allowed disabled:opacity-40` : chipClass}
    >
      {isPending ? <Spinner /> : <GitFork aria-hidden size={isIcon ? 18 : 12} />}
      {!isIcon && label}
    </button>
  )
  return (
    <div className="flex items-center gap-2">
      {isIcon ? (
        <TooltipRoot>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipPortal>
            <TooltipContent sideOffset={6} className={tooltipClass}>
              {label}
            </TooltipContent>
          </TooltipPortal>
        </TooltipRoot>
      ) : (
        button
      )}
      <ErrorMessage message={errorMessage} />
      {isChoosingBranch && <ForkDialog action={action} onClose={() => setIsChoosingBranch(false)} />}
    </div>
  )
}
