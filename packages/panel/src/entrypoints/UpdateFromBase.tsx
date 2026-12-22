import { useQuery } from '@spyria/db/react'
import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import type { ActionOutcome } from '@spyria/ui'
import { buttonClass, Spinner, smallGhostButtonClass } from '@spyria/ui'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { conflictPromptOf } from '../domain/workspace.ts'
import { getDevBranch } from '../queries/get-dev-branch.ts'
import { getDevWorkspace } from '../queries/get-dev-workspace.ts'
import type { GitActionOutcome } from './commands.ts'
import { usePanelCommands } from './providers.tsx'

type ConflictOutcome = GitActionOutcome & { conflicts: string[] }

export const UpdateFromBase = ({
  workspaceId,
  chatId,
  actionsSlot,
  baseBranch,
  onChanged,
  onOutcome,
}: {
  workspaceId: WorkspaceId
  chatId: ChatId
  actionsSlot: HTMLElement | null
  baseBranch: string
  onChanged: () => void
  onOutcome: (outcome: ActionOutcome) => void
}) => {
  const { memberId } = useSession()
  const { hasRepository, isOwner, isTurnRunning } = useQuery(getDevBranch, workspaceId, chatId, memberId)
  const { isAsleep } = useQuery(getDevWorkspace, workspaceId, chatId)
  const { runGitAction, sendMessage } = usePanelCommands()
  const [isUpdating, setIsUpdating] = useState(false)
  const [conflictOutcome, setConflictOutcome] = useState<ConflictOutcome>()
  if (!hasRepository || !isOwner) return null
  const unavailableReason = isTurnRunning
    ? 'Available when the agent’s turn ends'
    : isAsleep
      ? 'Available when the runtime is awake'
      : undefined
  const update = async () => {
    setIsUpdating(true)
    setConflictOutcome(undefined)
    const ran: GitActionOutcome = await runGitAction({ workspaceId, chatId, action: 'update' }).catch(() => ({
      isRefused: true,
      text: 'The git action failed',
    }))
    setIsUpdating(false)
    if (ran.conflicts) setConflictOutcome({ ...ran, conflicts: ran.conflicts })
    else onOutcome(ran)
    onChanged()
  }
  const askToResolve = async (conflicts: readonly string[]) => {
    setConflictOutcome(undefined)
    await sendMessage({ workspaceId, chatId, text: conflictPromptOf(baseBranch, conflicts) })
      .then(() => onOutcome({ isRefused: false, text: 'Asked the agent to resolve the conflicts' }))
      .catch(() => onOutcome({ isRefused: true, text: 'The request to the agent failed' }))
  }
  return (
    <>
      {actionsSlot &&
        createPortal(
          <button
            type="button"
            disabled={isUpdating || unavailableReason !== undefined}
            title={unavailableReason}
            onClick={update}
            className={`inline-flex items-center gap-1.5 ${smallGhostButtonClass}`}
          >
            {isUpdating && <Spinner />}
            Update from base
          </button>,
          actionsSlot,
        )}
      {conflictOutcome && (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm text-muted">
            {conflictOutcome.text}
          </p>
          <button type="button" onClick={() => askToResolve(conflictOutcome.conflicts)} className={buttonClass}>
            Ask the agent to resolve conflicts
          </button>
        </div>
      )}
    </>
  )
}
