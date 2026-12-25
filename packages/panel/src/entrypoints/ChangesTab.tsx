import { useQuery } from '@spyria/db/react'
import { useSession } from '@spyria/session'
import { iconButtonClass, useNotify } from '@spyria/ui'
import { ChevronsDownUp, ChevronsUpDown, FileDiff, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { branchStatusOf, changeGroupsOf } from '../domain/workspace.ts'
import { getBranchPullRequests } from '../queries/get-branch-pull-requests.ts'
import { getDevBranch } from '../queries/get-dev-branch.ts'
import { BranchStatusLine } from './BranchStatusLine.tsx'
import { ChangeGroupSections } from './ChangeGroupSections.tsx'
import { EarlierPullRequest } from './EarlierPullRequest.tsx'
import { EmptyState } from './EmptyState.tsx'
import { PullRequestSummary } from './PullRequestSummary.tsx'
import type { TabProps } from './TabProps.ts'
import { UpdateFromBase } from './UpdateFromBase.tsx'
import { emptyClass, moreCommitsNotice } from './ui.ts'
import { useFileExpansion } from './useFileExpansion.ts'
import { useWorkspaceReading } from './useWorkspaceReading.ts'
import { WorkspaceStatus } from './WorkspaceStatus.tsx'

const ChangesTab = ({ workspaceId, chatId, actionsSlot }: TabProps) => {
  const { memberId } = useSession()
  const { workingBranch, baseBranch } = useQuery(getDevBranch, workspaceId, chatId, memberId)
  const pullRequests = useQuery(getBranchPullRequests, workspaceId, chatId)
  const changesReading = useWorkspaceReading(workspaceId, chatId, 'changes')
  const commitsReading = useWorkspaceReading(workspaceId, chatId, 'commits')
  const statusReading = useWorkspaceReading(workspaceId, chatId, 'status')
  const notify = useNotify()
  const [isRefreshAsked, setIsRefreshAsked] = useState(false)
  const commits = commitsReading.reading
  const isRead = changesReading.reading !== undefined && commits !== undefined
  const changeGroups = changeGroupsOf(changesReading.reading, commits)
  const { isExpanded, toggle, isAnyExpanded, setAllCollapsed } = useFileExpansion(changeGroups)
  const ExpansionIcon = isAnyExpanded ? ChevronsDownUp : ChevronsUpDown
  const expansionLabel = isAnyExpanded ? 'Collapse all' : 'Open all'
  const status = branchStatusOf(statusReading.reading)
  const isRefreshing = changesReading.isLoading || commitsReading.isLoading || statusReading.isLoading
  const isRefreshDone = isRefreshAsked && !isRefreshing
  useEffect(() => {
    if (!isRefreshDone) return
    setIsRefreshAsked(false)
    notify({ text: 'Changes refreshed' })
  }, [isRefreshDone, notify])
  const refresh = () => {
    changesReading.refresh()
    commitsReading.refresh()
    statusReading.refresh()
  }
  const refreshAsked = () => {
    setIsRefreshAsked(true)
    refresh()
  }
  return (
    <div className="flex flex-col gap-4">
      <WorkspaceStatus workspaceId={workspaceId} chatId={chatId} />
      {workingBranch && baseBranch && (
        <BranchStatusLine workingBranch={workingBranch} baseBranch={baseBranch} status={status} />
      )}
      {baseBranch && (
        <UpdateFromBase
          workspaceId={workspaceId}
          chatId={chatId}
          actionsSlot={actionsSlot}
          baseBranch={baseBranch}
          onChanged={refresh}
          onOutcome={notify}
        />
      )}
      {actionsSlot &&
        createPortal(
          <>
            <button
              type="button"
              aria-label="Refresh"
              title="Refresh"
              aria-busy={isRefreshing}
              onClick={refreshAsked}
              className={`-order-1 ${iconButtonClass}`}
            >
              <RefreshCw aria-hidden className={`size-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
            {changeGroups.some(({ changes }) => changes.length > 0) && (
              <button
                type="button"
                aria-label={expansionLabel}
                title={expansionLabel}
                onClick={() => setAllCollapsed(isAnyExpanded)}
                className={`-order-1 ${iconButtonClass}`}
              >
                <ExpansionIcon aria-hidden className="size-4" />
              </button>
            )}
          </>,
          actionsSlot,
        )}
      {isRead && changeGroups.length === 0 && !pullRequests.current && pullRequests.earlier.length === 0 && (
        <EmptyState Icon={FileDiff} title="No changes" hint="Edits on the working branch against its base show here." />
      )}
      <ChangeGroupSections groups={changeGroups.filter(({ sha }) => !sha)} isExpanded={isExpanded} toggle={toggle} />
      {pullRequests.current && <PullRequestSummary pullRequest={pullRequests.current} />}
      <ChangeGroupSections groups={changeGroups.filter(({ sha }) => sha)} isExpanded={isExpanded} toggle={toggle} />
      {commits?.hasMoreCommits === true && <p className={emptyClass}>{moreCommitsNotice}</p>}
      {pullRequests.earlier.map((pullRequest) => (
        <EarlierPullRequest
          key={pullRequest.number}
          workspaceId={workspaceId}
          chatId={chatId}
          pullRequest={pullRequest}
        />
      ))}
    </div>
  )
}

export default ChangesTab
