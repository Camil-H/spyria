import type { RuntimeHostRow } from '@spyria/db'
import { hostContainerOf } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import { buttonClass, Dialog, ErrorMessage, useGuardedAction } from '@spyria/ui'
import { useEffect, useState } from 'react'
import { hostCommandOf } from '../domain/host-command.ts'
import { hostUpdateOf, updatesItself } from '../domain/host-version.ts'
import { CommandBox } from './HostCommandDialog.tsx'
import { useRuntimeCommands } from './providers.tsx'

const updateLabels = { needed: 'Update needed', available: 'Update available' }
const badgeClass = 'rounded-full border border-line px-2 py-0.5 text-xs'
const updateWaitMilliseconds = 15 * 60_000

type UpdateProgress = 'idle' | 'requested' | 'unfinished'
type VersionedHost = Pick<
  RuntimeHostRow,
  'workspaceId' | 'id' | 'status' | 'hostVersion' | 'protocolVersion' | 'ownerId' | 'capacity'
>

const useUpdateProgress = (hostVersion: string | null) => {
  const [progress, setProgress] = useState<UpdateProgress>('idle')
  useEffect(() => {
    if (progress !== 'requested') return
    const timer = setTimeout(() => setProgress('unfinished'), updateWaitMilliseconds)
    return () => clearTimeout(timer)
  }, [progress])
  useEffect(() => {
    if (hostVersion !== null) setProgress('idle')
  }, [hostVersion])
  return [progress, setProgress] as const
}

const UpdateFromHere = ({
  host,
  version,
  progress,
  onRequested,
}: {
  host: VersionedHost
  version: string
  progress: UpdateProgress
  onRequested: () => void
}) => {
  const commands = useRuntimeCommands()
  const { deployment } = useSession()
  const { errorMessage, isPending, run } = useGuardedAction()
  if (progress === 'requested')
    return (
      <p role="status" className="text-sm text-muted">
        Updating to {version}. The host restarts with the new version and keeps its sign-ins, token and runtimes. This
        page shows the new version when it is back.
      </p>
    )
  return (
    <>
      {progress === 'unfinished' && (
        <p role="alert" className="text-sm text-muted">
          The update did not finish and the host still runs {host.hostVersion}. If it started, the reason is in{' '}
          <code className="font-mono text-xs">docker logs {hostContainerOf(deployment)}-update</code> on that machine.
        </p>
      )}
      <p className="text-sm text-muted">
        Update it from here: it replaces itself with {version} and keeps its sign-ins, token and runtimes.
      </p>
      <button
        type="button"
        className={buttonClass}
        disabled={isPending}
        onClick={async () => {
          if (await run(() => commands.updateHost({ workspaceId: host.workspaceId, hostId: host.id }))) onRequested()
        }}
      >
        Update host
      </button>
      <ErrorMessage message={errorMessage} />
    </>
  )
}

export const HostVersion = ({ host }: { host: VersionedHost }) => {
  const { deployment, version, hostImage } = useSession()
  const [isDialogOpen, setDialogOpen] = useState(false)
  const [progress, setProgress] = useUpdateProgress(host.hostVersion)
  const update = hostUpdateOf(host, version)
  if (host.hostVersion === null && !update) return null
  const label = update && (progress === 'requested' ? 'Updating' : updateLabels[update])
  const command = hostCommandOf({
    deployment,
    origin: location.origin,
    image: hostImage,
    personal: host.ownerId !== null,
    update: true,
  })
  return (
    <>
      {host.hostVersion !== null && <span className="text-muted">{host.hostVersion}</span>}
      {label && (
        <button
          type="button"
          className={`${badgeClass} ${update === 'needed' ? 'font-medium text-ink' : 'text-muted'}`}
          onClick={() => setDialogOpen(true)}
        >
          {label}
        </button>
      )}
      {update && isDialogOpen && (
        <Dialog label={updateLabels[update]} closeLabel="Close" onClose={() => setDialogOpen(false)}>
          <p className="text-sm text-muted">
            {update === 'needed'
              ? `This host is too old for this Spyria and ${updatesItself(host) ? 'takes no work' : 'is refused'} until it is updated.`
              : `This host runs ${host.hostVersion} and Spyria is ${version}.`}
          </p>
          {updatesItself(host) ? (
            <>
              <UpdateFromHere
                host={host}
                version={version}
                progress={progress}
                onRequested={() => setProgress('requested')}
              />
              <p className="text-sm text-muted">Or run this on that machine:</p>
            </>
          ) : (
            <p className="text-sm text-muted">
              To update it, run this on that machine; its sign-ins and token are kept:
            </p>
          )}
          <CommandBox command={command} />
        </Dialog>
      )}
    </>
  )
}
