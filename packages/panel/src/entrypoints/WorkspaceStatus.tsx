import { useQuery } from '@spyria/db/react'
import { inlineActionClass, Spinner } from '@spyria/ui'
import { useState } from 'react'
import { getDevWorkspace } from '../queries/get-dev-workspace.ts'
import { usePanelCommands } from './providers.tsx'
import type { TabProps } from './TabProps.ts'

type StatusProps = Pick<TabProps, 'workspaceId' | 'chatId'>

const AsleepStatus = ({
  workspaceId,
  chatId,
  isStopped,
  canWake,
  isFrozen,
}: StatusProps & { isStopped: boolean; canWake: boolean; isFrozen: boolean }) => {
  const { wakeWorkspace } = usePanelCommands()
  const [wakeState, setWakeState] = useState<'idle' | 'waking' | 'failed'>('idle')
  const wake = () => {
    setWakeState('waking')
    wakeWorkspace({ workspaceId, chatId }).then(
      () => setWakeState('idle'),
      () => setWakeState('failed'),
    )
  }
  return (
    <p
      role="status"
      className="mb-3 flex flex-wrap items-center gap-2 rounded-md bg-hover px-2 py-1 text-xs text-muted"
    >
      {isStopped ? 'Runtime asleep' : 'Runtime going to sleep'} · showing the last snapshot
      {wakeState === 'waking' ? (
        <Spinner />
      ) : (
        canWake && (
          <button type="button" onClick={wake} className={inlineActionClass}>
            Wake
          </button>
        )
      )}
      {wakeState === 'failed' && <span className="text-ink">Could not wake the runtime</span>}
      {isFrozen && <span>· The owner of this chat left the workspace, so its runtime stays asleep</span>}
    </p>
  )
}

export const WorkspaceStatus = ({ workspaceId, chatId }: StatusProps) => {
  const { isAsleep, isStopped, canWake, isFrozen } = useQuery(getDevWorkspace, workspaceId, chatId)
  return isAsleep ? (
    <AsleepStatus
      workspaceId={workspaceId}
      chatId={chatId}
      isStopped={isStopped}
      canWake={canWake}
      isFrozen={isFrozen}
    />
  ) : null
}
