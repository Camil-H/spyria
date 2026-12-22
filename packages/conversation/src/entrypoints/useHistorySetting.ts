import type { WorkspaceId } from '@spyria/kernel'
import { failureMessageOf } from '@spyria/ui'
import { useEffect, useState } from 'react'
import type { HistorySetting } from '../domain/history.ts'
import { useConversationCommands } from './providers.tsx'

export const useHistorySetting = (workspaceId: WorkspaceId) => {
  const commands = useConversationCommands()
  const [setting, setSetting] = useState<HistorySetting | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  useEffect(() => {
    let isCurrent = true
    commands.readHistoryPeriod({ workspaceId }).then(
      (read) => isCurrent && setSetting(read),
      (error: unknown) => isCurrent && setLoadError(failureMessageOf(error)),
    )
    return () => {
      isCurrent = false
    }
  }, [commands, workspaceId])
  return { setting, setSetting, loadError }
}
