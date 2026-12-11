import { useQuery } from '@spyria/db/react'
import type { ChatId, WorkspaceId } from '@spyria/kernel'
import { calloutClass } from '@spyria/ui'
import { getRuntimeStatus } from '../queries/get-runtime-status.ts'

export const MachineOfflineNotice = ({ workspaceId, chatId }: { workspaceId: WorkspaceId; chatId: ChatId }) =>
  useQuery(getRuntimeStatus, workspaceId, chatId) === 'Host offline' && (
    <p role="note" className={`${calloutClass} py-2 text-xs`}>
      The machine this chat runs on is offline or asleep. The agent answers once it is back.
    </p>
  )
