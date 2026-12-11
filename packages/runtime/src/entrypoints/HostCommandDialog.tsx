import type { HarnessId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import { CopyButton, Dialog, ghostButtonClass, inlineActionClass } from '@spyria/ui'
import { useEffect, useState } from 'react'
import { hostCommandOf, hostScriptPath } from '../domain/host-command.ts'

export const useCloseOnceDone = (isDone: boolean, close: () => void) => {
  const [wasDoneWhenOpened] = useState(isDone)
  useEffect(() => {
    if (isDone && !wasDoneWhenOpened) close()
  }, [isDone, wasDoneWhenOpened, close])
}

export const PersonalNotice = ({ toolName }: { toolName?: string }) => (
  <p className="text-sm text-muted">
    {toolName
      ? `This runs Spyria's agent container on this computer and signs in to ${toolName} with your own plan. The sign-in never leaves this computer.`
      : "This runs Spyria's agent container on this computer. Your sign-ins never leave this computer."}{' '}
    <strong className="text-ink">Never run it on a machine others use.</strong>
  </p>
)

export const CommandBox = ({ command, runsHostScript = false }: { command: string; runsHostScript?: boolean }) => (
  <>
    <textarea
      readOnly
      aria-label="Command"
      rows={3}
      value={command}
      className="resize-none overflow-auto rounded-md border border-line bg-app p-2 font-mono text-xs text-ink"
    />
    <div className="flex items-center gap-4">
      <CopyButton text={command} className={ghostButtonClass} />
      {runsHostScript && (
        <a href={hostScriptPath} target="_blank" rel="noreferrer" className={`text-sm ${inlineActionClass}`}>
          Read the script
        </a>
      )}
    </div>
  </>
)

export const HostCommand = ({ code, personal, signIn }: { code: string; personal?: boolean; signIn?: HarnessId }) => {
  const { deployment, hostImage } = useSession()
  return (
    <>
      <p className="text-sm text-muted">
        Run this command in a terminal within 15 minutes
        {location.hostname === 'localhost' && !hostImage && ', from the Spyria repo folder'}. The code works once.
      </p>
      <p className="text-sm text-muted">
        It downloads a short script from Spyria that checks Docker is running, then starts one container. That container
        connects out to Spyria, opens no port, and runs each AI chat in its own sandboxed container.
      </p>
      <CommandBox
        runsHostScript
        command={hostCommandOf({ deployment, origin: location.origin, code, personal, signIn })}
      />
    </>
  )
}

export const HostCommandDialog = ({
  label,
  code,
  personal = false,
  isConnected,
  onClose,
}: {
  label: string
  code: string
  personal?: boolean
  isConnected: boolean
  onClose: () => void
}) => {
  useCloseOnceDone(isConnected, onClose)
  return (
    <Dialog label={label} closeLabel="Close" onClose={onClose}>
      {personal && <PersonalNotice />}
      <HostCommand code={code} personal={personal} />
    </Dialog>
  )
}
