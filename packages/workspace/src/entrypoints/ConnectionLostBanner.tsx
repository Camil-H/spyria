import { useIsWorkspaceConnected } from '@spyria/db/react'
import type { WorkspaceId } from '@spyria/kernel'
import { inlineActionClass, Spinner } from '@spyria/ui'
import { useEffect, useState } from 'react'

const lostAfterMilliseconds = 3000

const useIsConnectionLost = (workspaceId: WorkspaceId) => {
  const isConnected = useIsWorkspaceConnected(workspaceId)
  const [hasConnected, setHasConnected] = useState(false)
  const [isLost, setIsLost] = useState(false)
  if (isConnected && !hasConnected) setHasConnected(true)
  if (isConnected && isLost) setIsLost(false)
  const isDisconnected = hasConnected && !isConnected
  useEffect(() => {
    if (!isDisconnected) return
    const timer = setTimeout(() => setIsLost(true), lostAfterMilliseconds)
    return () => clearTimeout(timer)
  }, [isDisconnected])
  return isLost
}

export const ConnectionLostBanner = ({ workspaceId }: { workspaceId: WorkspaceId }) =>
  useIsConnectionLost(workspaceId) && (
    <div
      role="status"
      className="fixed top-3 left-1/2 z-50 flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-full border border-line bg-raised/95 py-1.5 pr-4 pl-3 text-sm text-ink shadow-xl backdrop-blur"
    >
      <Spinner />
      <span>Connection to Spyria lost. Reconnecting…</span>
      <button type="button" className={inlineActionClass} onClick={() => location.reload()}>
        Reload
      </button>
    </div>
  )
