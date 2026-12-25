import { iconButtonClass } from '@spyria/ui'
import { ChevronDown, ChevronRight, GitPullRequest } from 'lucide-react'
import { type BranchPullRequest, checksLabelOf, pullRequestStateLabels } from '../domain/pull-requests.ts'

export const PullRequestSummary = ({
  pullRequest,
  isOpen,
  onToggle,
}: {
  pullRequest: BranchPullRequest
  isOpen?: boolean
  onToggle?: () => void
}) => {
  const checks = checksLabelOf(pullRequest)
  const ToggleIcon = isOpen ? ChevronDown : ChevronRight
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-raised p-2 text-xs">
      {onToggle && (
        <button
          type="button"
          aria-expanded={isOpen}
          aria-label={isOpen ? 'Hide its commits' : 'Show its commits'}
          title={isOpen ? 'Hide its commits' : 'Show its commits'}
          onClick={onToggle}
          className={iconButtonClass}
        >
          <ToggleIcon aria-hidden className="size-4" />
        </button>
      )}
      <GitPullRequest aria-hidden className="size-4 shrink-0 text-muted" />
      <a href={pullRequest.url} target="_blank" rel="noreferrer" className="min-w-0 font-medium hover:underline">
        #{pullRequest.number} {pullRequest.title}
      </a>
      <span className="rounded-full bg-hover px-2 py-0.5 text-muted">{pullRequestStateLabels[pullRequest.state]}</span>
      {checks && <span className="text-muted">{checks}</span>}
    </div>
  )
}
