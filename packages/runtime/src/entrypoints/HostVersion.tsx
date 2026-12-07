import type { RuntimeHostRow } from '@spyria/db'
import { useSession } from '@spyria/session'
import { buttonClass, Dialog, ErrorMessage, useGuardedAction } from '@spyria/ui'
import { useState } from 'react'
import { hostCommandOf } from '../domain/host-command.ts'
import { canUpdateFromSpyria, hostUpdateOf } from '../domain/host-version.ts'
import { CommandBox } from './HostCommandDialog.tsx'
import { useRuntimeCommands } from './providers.tsx'

const updateLabels = { needed: 'Update needed', available: 'Update available' }
const badgeClass = 'rounded-full border border-line px-2 py-0.5 text-xs'

type VersionedHost = Pick<
  RuntimeHostRow,
  'workspaceId' | 'id' | 'status' | 'hostVersion' | 'protocolVersion' | 'ownerId' | 'capacity'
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
  const label = update && updateLabels[update]
  const closeDialog = () => setDialogOpen(false)
  const updatesFromSpyria = canUpdateFromSpyria(host)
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
      {label && isDialogOpen && (
        <Dialog label={label} closeLabel="Close" onClose={closeDialog}>
          <p className="text-sm text-muted">
            {update === 'needed' && updatesFromSpyria
              ? 'This host is too old for this Spyria and takes no work until it is updated. Updating keeps its sign-ins and token.'
              : update === 'needed'
                ? 'This host is too old for this Spyria and is refused until it is updated. Run this on that machine; its sign-ins and token are kept:'
                : updatesFromSpyria
                  ? `This host runs ${host.hostVersion} and Spyria is ${version}. Updating keeps its sign-ins and token.`
                  : `This host runs ${host.hostVersion} and Spyria is ${version}. To update it, run this on that machine; its sign-ins and token are kept:`}
          </p>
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
