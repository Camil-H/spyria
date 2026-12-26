import { useQuery } from '@spyria/db/react'
import { type ChatId, isExternalGuestRole, memberId as toMemberId, type WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import { buttonClass, ErrorMessage, fieldClass, useGuardedAction, useNotifiedRun } from '@spyria/ui'
import { type SubmitEvent, useState } from 'react'
import { listMembers } from '../queries/list-members.ts'
import { useWorkspaceCommands } from './providers.tsx'
import { useWorkspacePermissions } from './useWorkspacePermissions.ts'

export const TransferChatForm = ({ workspaceId, chatId }: { workspaceId: WorkspaceId; chatId: ChatId }) => {
  const commands = useWorkspaceCommands()
  const { memberId } = useSession()
  const canTransfer = useWorkspacePermissions(workspaceId).includes('members.manage')
  const members = useQuery(listMembers, workspaceId).filter((member) => !isExternalGuestRole(member.role))
  const [ownerId, setOwnerId] = useState<string>(memberId)
  const { errorMessage, isPending, run: runGuarded } = useGuardedAction()
  const run = useNotifiedRun(runGuarded)
  if (!canTransfer) return null
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    const newOwnerName = members.find((member) => member.id === ownerId)?.name ?? 'the new owner'
    await run(
      () => commands.transferChat({ workspaceId, chatId, ownerId: toMemberId(ownerId) }),
      `Chat transferred to ${newOwnerName}`,
    )
  }
  return (
    <form aria-label="Transfer chat" onSubmit={submit} className="flex flex-wrap items-center justify-center gap-2">
      <select
        aria-label="Transfer to"
        className={fieldClass}
        value={ownerId}
        onChange={(event) => setOwnerId(event.target.value)}
      >
        {members.map((member) => (
          <option key={member.id} value={member.id}>
            {member.name}
          </option>
        ))}
      </select>
      <button type="submit" className={buttonClass} disabled={isPending}>
        Transfer
      </button>
      <ErrorMessage message={errorMessage} />
    </form>
  )
}
