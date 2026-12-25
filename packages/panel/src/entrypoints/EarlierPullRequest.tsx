import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { useState } from 'react'
import type { BranchPullRequest } from '../domain/pull-requests.ts'
import { commitGroupsOf, type WorkspaceReading } from '../domain/workspace.ts'
import { ChangeGroupSections } from './ChangeGroupSections.tsx'
import { PullRequestSummary } from './PullRequestSummary.tsx'
import { usePanelCommands } from './providers.tsx'
import { emptyClass } from './ui.ts'
import { useFileExpansion } from './useFileExpansion.ts'

export const EarlierPullRequest = ({
  workspaceId,
  chatId,
  pullRequest,
}: {
  workspaceId: WorkspaceId
  chatId: ChatId
  pullRequest: BranchPullRequest
}) => {
  const { readPullRequestCommits } = usePanelCommands()
  const [isOpen, setIsOpen] = useState(false)
  const [reading, setReading] = useState<WorkspaceReading>()
  const [failure, setFailure] = useState<string>()
  const groups = reading ? commitGroupsOf(reading) : []
  const { isExpanded, toggle } = useFileExpansion(groups)
  const toggleOpen = () => {
    setIsOpen(!isOpen)
    if (reading !== undefined) return
    setFailure(undefined)
    void readPullRequestCommits({ workspaceId, chatId, number: pullRequest.number }).then(setReading, () =>
      setFailure('Its commits could not be read from GitHub'),
    )
  }
  return (
    <section aria-label={`Pull request #${pullRequest.number}`} className="flex flex-col gap-4">
      <PullRequestSummary pullRequest={pullRequest} isOpen={isOpen} onToggle={toggleOpen} />
      {isOpen && reading === undefined && !failure && <p className={emptyClass}>Reading its commits…</p>}
      {isOpen && failure && <p className={emptyClass}>{failure}</p>}
      {isOpen && <ChangeGroupSections groups={groups} isExpanded={isExpanded} toggle={toggle} />}
      {isOpen && reading?.hasMoreCommits === true && <p className={emptyClass}>Showing its latest 30 commits</p>}
    </section>
  )
}
