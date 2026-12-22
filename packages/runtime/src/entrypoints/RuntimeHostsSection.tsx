import { type MachineCountsRow, planLimitsIn, type RuntimeHostRow } from '@spyria/db'
import { useQuery } from '@spyria/db/react'
import type { RuntimeHostId, WorkspaceId } from '@spyria/kernel'
import { useSession } from '@spyria/session'
import {
  AddButton,
  buttonClass,
  cardClass,
  Dialog,
  ErrorMessage,
  fieldClass,
  LabelledSection,
  labelClass,
  PlanFeatureNotice,
  RowMenu,
  rowClass,
  rowListClass,
  StatusBadge,
  type StatusTone,
  Switch,
  smallButtonClass,
  useGuardedAction,
} from '@spyria/ui'
import { type SubmitEvent, useState } from 'react'
import { isClaimExpired } from '../domain/claim.ts'
import { listRuntimeHosts, localSessionsOf, machineCountsOf } from '../queries/list-runtime-hosts.ts'
import { CreatedHostDialog, isCreatedHostRow, MachineHours, RemoveCreatedHostDialog } from './CreatedHostDialogs.tsx'
import { HostCommandDialog } from './HostCommandDialog.tsx'
import { HostVersion } from './HostVersion.tsx'
import { useRuntimeCommands } from './providers.tsx'
import { RemoveHostDialog } from './RemoveHostDialog.tsx'

type OpenDialog =
  | { kind: 'add' }
  | { kind: 'create' }
  | { kind: 'edit'; host: RuntimeHostRow }
  | { kind: 'command'; label: string; hostId: RuntimeHostId; code: string }
  | { kind: 'remove'; host: RuntimeHostRow }
  | null

const gibibyte = 1024 ** 3
const badgeClass = 'rounded-full border border-line px-2 py-0.5 text-xs text-muted'
const riskBadgeClass = 'rounded-full border border-callout-edge bg-callout px-2 py-0.5 text-xs text-ink'
const statusLabels = {
  waiting: 'Waiting for the host',
  online: 'Online',
  offline: 'Offline',
  expired: 'Code expired',
  creating: 'Creating…',
  starting: 'Starting…',
  stopping: 'Stopping…',
  stopped: 'Stopped',
  failed: 'Could not start',
}
type HostStatus = keyof typeof statusLabels
const statusTones: Record<HostStatus, StatusTone> = {
  waiting: 'off',
  online: 'ok',
  offline: 'attention',
  expired: 'attention',
  creating: 'off',
  starting: 'off',
  stopping: 'off',
  stopped: 'off',
  failed: 'attention',
}
const machineUsageOf = ({ machines, claudeCode, codex }: Omit<MachineCountsRow, 'workspaceId'>) =>
  `${machines === 1 ? '1 member uses' : `${machines} members use`} their machine: ${claudeCode} signed in to Claude Code, ${codex} to Codex`

const createdHostStatusOf = (host: RuntimeHostRow): HostStatus | undefined => {
  if (!host.machineState) return undefined
  if (host.machineState !== 'running') return host.machineState
  if (host.machineDesiredState !== 'running') return 'stopping'
  return host.status === 'waiting' ? 'starting' : host.status
}

export const hostStatusOf = (host: RuntimeHostRow): HostStatus =>
  createdHostStatusOf(host) ??
  (host.status === 'waiting' && host.claimExpiresAt !== null && isClaimExpired(host.claimExpiresAt, Date.now())
    ? 'expired'
    : host.status)

export const statusLabelOf = (host: RuntimeHostRow) => statusLabels[hostStatusOf(host)]

const AddHostDialog = ({ add, onClose }: { add: (name: string) => Promise<void>; onClose: () => void }) => {
  const [name, setName] = useState('')
  const { errorMessage, run } = useGuardedAction()
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    await run(() => add(name))
  }
  return (
    <Dialog label="Add runtime host" onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <label className={labelClass}>
          Host name
          <input className={fieldClass} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <ErrorMessage message={errorMessage} />
        <button type="submit" className={buttonClass} disabled={name.trim() === ''}>
          Add
        </button>
      </form>
    </Dialog>
  )
}

export const MemberLocalRuntimesSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useRuntimeCommands()
  const localSessions = useQuery(localSessionsOf, workspaceId)
  const machineCounts = useQuery(machineCountsOf, workspaceId)
  return (
    <LabelledSection title="Member local runtimes">
      <p className="-mt-2 text-sm text-muted">
        Members run Claude Code or Codex on their own computer, with their own subscription
      </p>
      <div className={rowListClass}>
        <div className={rowClass}>
          <Switch
            label="Members can run sessions on their own machine"
            isOn={localSessions}
            onToggle={() => commands.setLocalSessions({ workspaceId, isOn: !localSessions })}
          />
        </div>
        {machineCounts.machines > 0 && <p className={`${rowClass} text-muted`}>{machineUsageOf(machineCounts)}</p>}
      </div>
    </LabelledSection>
  )
}

const HostCapacity = ({ host }: { host: RuntimeHostRow }) => {
  if (!host.capacity) return null
  const usedShare = host.capacity.cap === 0 ? 0 : Math.min(1, host.runningRuntimes / host.capacity.cap)
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="flex items-center gap-2">
        <span aria-hidden className="h-1.5 w-16 overflow-hidden rounded-full bg-selected">
          <span className="block h-full bg-success" style={{ width: `${usedShare * 100}%` }} />
        </span>
        <span>
          {host.runningRuntimes} / {host.capacity.cap} runtimes
        </span>
      </span>
      <span className="text-muted">
        <span>{host.capacity.cpus} CPUs</span> · <span>{(host.capacity.memoryBytes / gibibyte).toFixed(1)} GB</span>
      </span>
      <span
        className={host.capacity.rootless ? badgeClass : riskBadgeClass}
        title={
          host.capacity.rootless
            ? 'Docker runs without root on this host'
            : 'Docker on this host runs as root: containers are isolated but the daemon has root on the host'
        }
      >
        {host.capacity.rootless ? 'Rootless Docker' : 'Docker runs as root'}
      </span>
      {!host.capacity.limitsEnforced && <span className={riskBadgeClass}>Limits not enforced</span>}
    </span>
  )
}

export const RuntimeHostsSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useRuntimeCommands()
  const hosts = useQuery(listRuntimeHosts, workspaceId)
  const { runtimeHosts: hasRuntimeHostsOnPlan } = useQuery(planLimitsIn, workspaceId)
  const [openDialog, setOpenDialog] = useState<OpenDialog>(null)
  const closeDialog = () => setOpenDialog(null)
  const hostAction = useGuardedAction()
  const [actedHostId, setActedHostId] = useState<RuntimeHostId | null>(null)
  const actOn = (hostId: RuntimeHostId, action: () => Promise<unknown>) => {
    setActedHostId(hostId)
    return hostAction.run(action)
  }
  const { createdHostLimit = 0 } = useSession()
  const createdHosts = hosts.filter(isCreatedHostRow)
  const canCreateHost = createdHosts.length < createdHostLimit
  const menuItemsOf = (host: RuntimeHostRow) => {
    const hostInput = { workspaceId, hostId: host.id }
    const remove = { label: 'Remove', onSelect: () => setOpenDialog({ kind: 'remove', host }) }
    if (!isCreatedHostRow(host)) return [remove]
    return [
      { label: 'Edit', onSelect: () => setOpenDialog({ kind: 'edit', host }) },
      ...(host.machineState === 'running' && host.machineDesiredState === 'running' && host.runningRuntimes === 0
        ? [{ label: 'Restart now', onSelect: () => actOn(host.id, () => commands.restartCreatedHost(hostInput)) }]
        : []),
      ...(host.machineState === 'stopped' || host.machineState === 'failed'
        ? [
            {
              label: host.machineState === 'failed' ? 'Try again' : 'Start',
              onSelect: () => actOn(host.id, () => commands.startCreatedHost(hostInput)),
            },
          ]
        : []),
      remove,
    ]
  }
  const showCommand = (label: string, hostId: RuntimeHostId, code: string) =>
    setOpenDialog({ kind: 'command', label, hostId, code })
  return (
    <LabelledSection title="Runtime hosts">
      <div className="-mt-2 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted">The machines that run agent sessions in containers</p>
        <span className="flex items-center gap-2">
          {canCreateHost && (
            <button
              type="button"
              className={smallButtonClass}
              disabled={!hasRuntimeHostsOnPlan}
              onClick={() => setOpenDialog({ kind: 'create' })}
            >
              Create a host
            </button>
          )}
          <AddButton
            label="Add runtime host"
            isDisabled={!hasRuntimeHostsOnPlan}
            onClick={() => setOpenDialog({ kind: 'add' })}
          />
        </span>
      </div>
      {!hasRuntimeHostsOnPlan && (
        <PlanFeatureNotice plan="team" limit="Runtime hosts, for Pi chats and dev chats with quality gates:" />
      )}
      {hosts.length === 0 ? (
        <p className={`${cardClass} px-4 py-6 text-center text-sm text-muted`}>No runtime host yet</p>
      ) : (
        <ul aria-label="Hosts" className={rowListClass}>
          {hosts.map((host) => {
            const status = hostStatusOf(host)
            return (
              <li key={host.id} className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 text-sm">
                <span className="flex min-w-0 flex-1 flex-col gap-1 md:w-48 md:flex-none">
                  <span className="truncate font-medium">{host.name}</span>
                  <StatusBadge tone={statusTones[status]}>{statusLabels[status]}</StatusBadge>
                  {status === 'failed' && host.machineFailure && (
                    <span className="text-muted">{host.machineFailure}</span>
                  )}
                  {host.id === actedHostId && <ErrorMessage message={hostAction.errorMessage} />}
                </span>
                <span className="min-w-0 max-md:order-last max-md:basis-full md:flex-1">
                  <HostCapacity host={host} />
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <HostVersion host={host} />
                  {status === 'expired' && !isCreatedHostRow(host) && (
                    <button
                      type="button"
                      className={smallButtonClass}
                      onClick={async () =>
                        showCommand('New command', host.id, await commands.renewCode({ workspaceId, hostId: host.id }))
                      }
                    >
                      New command
                    </button>
                  )}
                  <RowMenu label={`Actions for ${host.name}`} items={menuItemsOf(host)} />
                </span>
              </li>
            )
          })}
        </ul>
      )}
      {createdHostLimit > 0 && createdHosts.length > 0 && <MachineHours workspaceId={workspaceId} />}
      {openDialog?.kind === 'create' && (
        <CreatedHostDialog save={(choices) => commands.createHost({ workspaceId, ...choices })} onClose={closeDialog} />
      )}
      {openDialog?.kind === 'edit' && (
        <CreatedHostDialog
          host={openDialog.host}
          save={({ size, idleStopMinutes }) =>
            commands.editCreatedHost({ workspaceId, hostId: openDialog.host.id, size, idleStopMinutes })
          }
          onClose={closeDialog}
        />
      )}
      {openDialog?.kind === 'remove' && isCreatedHostRow(openDialog.host) && (
        <RemoveCreatedHostDialog
          host={openDialog.host}
          remove={() => commands.removeHost({ workspaceId, hostId: openDialog.host.id, deleteRuntimes: true })}
          onClose={closeDialog}
        />
      )}
      {openDialog?.kind === 'add' && (
        <AddHostDialog
          add={async (name) => {
            const { id, code } = await commands.addHost({ workspaceId, name })
            showCommand('Add runtime host', id, code)
          }}
          onClose={closeDialog}
        />
      )}
      {openDialog?.kind === 'command' && (
        <HostCommandDialog
          label={openDialog.label}
          code={openDialog.code}
          isConnected={hosts.some((host) => host.id === openDialog.hostId && host.status === 'online')}
          onClose={closeDialog}
        />
      )}
      {openDialog?.kind === 'remove' && !isCreatedHostRow(openDialog.host) && (
        <RemoveHostDialog
          label="Remove runtime host"
          subject={openDialog.host.name}
          noun="host"
          remove={(deleteRuntimes) => commands.removeHost({ workspaceId, hostId: openDialog.host.id, deleteRuntimes })}
          onClose={closeDialog}
        />
      )}
    </LabelledSection>
  )
}
