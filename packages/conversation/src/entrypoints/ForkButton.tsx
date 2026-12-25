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

export type ForkBranches = { startBranches: string[]; workingBranches: string[] }

export type ForkAction = {
  branch: string | null
  baseBranch: string | null
  listBranches: () => Promise<ForkBranches>
  fork: (branch: { workingBranch: string | null; startBranch: string | null }) => Promise<unknown>
}

type BranchChoice = 'new' | 'existing'

const forkLabel = 'Fork into my session'
const branchQuestion = 'Which branch does your fork work on?'
const chipClass = `flex w-fit items-center gap-1 rounded-full border border-line px-2 py-0.5 text-xs text-ink hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60 ${focusRing}`

const BranchSelect = ({
  label,
  value,
  branches,
  nameOf = (branch) => branch,
  onChange,
}: {
  label: string
  value: string
  branches: string[] | undefined
  nameOf?: (branch: string) => string
  onChange: (branch: string) => void
}) => (
  <label className={labelClass}>
    {label}
    <select
      className={fieldClass}
      value={value}
      disabled={!branches || branches.length === 0}
      onChange={(event) => onChange(event.target.value)}
    >
      {!branches && <option value="">Loading…</option>}
      {branches?.map((name) => (
        <option key={name} value={name}>
          {nameOf(name)}
        </option>
      ))}
    </select>
  </label>
)

type BranchListing = { branches?: ForkBranches; failure: string | null }

const defaultWorkingBranchOf = (branch: string | null, workingBranches: string[] | undefined) =>
  branch && workingBranches?.includes(branch) ? branch : (workingBranches?.[0] ?? '')

const ForkDialog = ({
  action: { branch, baseBranch, fork },
  listing: { branches, failure: listingFailure },
  onClose,
}: {
  action: ForkAction
  listing: BranchListing
  onClose: () => void
}) => {
  const { errorMessage, isPending, run } = useGuardedAction()
  const [choice, setChoice] = useState<BranchChoice>('new')
  const [startBranch, setStartBranch] = useState(branch ?? '')
  const [chosenWorkingBranch, setWorkingBranch] = useState<string>()
  const workingBranch = chosenWorkingBranch ?? defaultWorkingBranchOf(branch, branches?.workingBranches)
  const knownStartBranches = [baseBranch, branch].filter((name): name is string => name !== null)
  const startBranches = branches?.startBranches.length ? branches.startBranches : knownStartBranches
  const startBranchNameOf = (name: string) =>
    name === baseBranch ? `${name} (base branch)` : name === branch ? `${name} (this chat's branch)` : name
  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    run(() => fork(choice === 'new' ? { workingBranch: null, startBranch } : { workingBranch, startBranch: null }))
  }
  const isExisting = choice === 'existing'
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
            options={['new', 'existing'] as const}
            labels={{ new: 'New branch', existing: 'Use a branch' }}
            value={choice}
            onChange={setChoice}
          />
        </div>
        {isExisting ? (
          <BranchSelect
            label="Branch"
            value={workingBranch}
            branches={branches?.workingBranches}
            onChange={setWorkingBranch}
          />
        ) : (
          <BranchSelect
            label="Starts from"
            value={startBranch}
            branches={startBranches}
            nameOf={startBranchNameOf}
            onChange={setStartBranch}
          />
        )}
        <ErrorMessage message={errorMessage ?? (isExisting ? listingFailure : null)} />
        <button
          type="submit"
          className={buttonClass}
          disabled={isPending || !(isExisting ? workingBranch : startBranch)}
        >
          {isPending ? 'Forking…' : 'Fork'}
        </button>
      </form>
    </Dialog>
  )
}

export const ForkButton = ({ action, isIcon = false }: { action: ForkAction; isIcon?: boolean }) => {
  const { errorMessage, isPending, run } = useGuardedAction()
  const [listing, setListing] = useState<BranchListing>()
  const chooseBranch = () => {
    setListing({ failure: null })
    action.listBranches().then(
      (branches) => setListing((open) => open && { branches, failure: null }),
      (error: Error) =>
        setListing((open) => open && { branches: { startBranches: [], workingBranches: [] }, failure: error.message }),
    )
  }
  const label = isPending ? 'Forking…' : forkLabel
  const button = (
    <button
      type="button"
      aria-label={isIcon ? label : undefined}
      disabled={isPending}
      onClick={() =>
        action.branch === null ? run(() => action.fork({ workingBranch: null, startBranch: null })) : chooseBranch()
      }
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
      {listing && <ForkDialog action={action} listing={listing} onClose={() => setListing(undefined)} />}
    </div>
  )
}
