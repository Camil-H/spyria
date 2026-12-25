import type { MemberId, WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import { useNavigate } from 'react-router'
import { directChatIdOf } from '../domain/direct-chat.ts'
import { useWorkspaceCommands } from './providers.tsx'

export const useOpenDirectChat = (workspaceId: WorkspaceId) => {
  const commands = useWorkspaceCommands()
  const { memberId: viewerId } = useSession()
  const navigate = useNavigate()
  return async (memberId: MemberId) => {
    await commands.openDirectChat({ workspaceId, memberId })
    navigate(`/w/${workspaceId}/chats/${directChatIdOf(viewerId, memberId)}`)
  }
}
