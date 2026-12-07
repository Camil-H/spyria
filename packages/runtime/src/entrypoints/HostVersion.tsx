import type { RuntimeHostRow } from '@spyria/db'
import { useSession } from '@spyria/session'
import { buttonClass, Dialog, ErrorMessage, useGuardedAction } from '@spyria/ui'
import { useState } from 'react'
import { hostCommandOf } from '../domain/host-command.ts'
import { canUpdateFromSpyria, hostUpdateOf, updateMessageOf } from '../domain/host-version.ts'
import { CommandBox } from './HostCommandDialog.tsx'
import { useRuntimeCommands } from './providers.tsx'

const updateLabels = { needed: 'Update needed', available: 'Update available' }
const badgeClass = 'rounded-full border border-line px-2 py-0.5 text-xs'

type VersionedHost = Pick<
  RuntimeHostRow,
  'workspaceId' | 'id' | 'status' | 'hostVersion' | 'protocolVersion' | 'ownerId'
>

const UpdateNow = ({ host, onUpdated }: { host: VersionedHost; onUpdated: () => void }) => {
  const commands = useRuntimeCommands()
  const { errorMessage, isPending, run } = useGuardedAction()
  const update = async () => {
    if (await run(() => commands.updateHost({ workspaceId: host.workspaceId, hostId: host.id }))) onUpdated()
  }
  return (
    <>
      <button type="button" className={`${buttonClass} self-start`} disabled={isPending} onClick={update}>
        {isPending ? 'Updating…' : 'Update now'}
      </button>
      <ErrorMessage message={errorMessage} />
      <p className="text-sm text-muted">Or run this on that machine:</p>
    </>
  )
}

export const HostVersion = ({ host }: { host: VersionedHost }) => {
  const { deployment, version, hostImage } = useSession()
  const [isDialogOpen, setDialogOpen] = useState(false)
  const update = hostUpdateOf(host, version)
  if (host.hostVersion === null && !update) return null
  const closeDialog = () => setDialogOpen(false)
  const updatesFromSpyria = canUpdateFromSpyria(host)
  return (
    <>
      {host.hostVersion !== null && <span className="text-muted">{host.hostVersion}</span>}
      {update && (
        <button
          type="button"
          className={`${badgeClass} ${update === 'needed' ? 'font-medium text-ink' : 'text-muted'}`}
          onClick={() => setDialogOpen(true)}
        >
          {updateLabels[update]}
        </button>
      )}
      {update && isDialogOpen && (
        <Dialog label={updateLabels[update]} closeLabel="Close" onClose={closeDialog}>
          <p className="text-sm text-muted">{updateMessageOf(host, update, version)}</p>
          {updatesFromSpyria && <UpdateNow host={host} onUpdated={closeDialog} />}
          <CommandBox
            command={hostCommandOf({
              deployment,
              origin: location.origin,
              image: hostImage,
              personal: host.ownerId !== null,
              update: true,
            })}
          />
          {host.status === 'online' && !updatesFromSpyria && (
            <p className="text-sm text-muted">After this update, you can update this host from here.</p>
          )}
        </Dialog>
      )}
    </>
  )
}
