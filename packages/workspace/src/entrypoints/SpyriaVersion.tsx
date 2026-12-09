import type { WorkspaceId } from '@spyria/kernel'
import { buttonClass, Dialog, ErrorMessage, inlineActionClass, useGuardedAction } from '@spyria/ui'
import { CircleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { SpyriaVersionView } from '../domain/spyria-version.ts'
import { useWorkspaceCommands } from './providers.tsx'

const pollMilliseconds = 5000

const UpgradeDialog = ({
  view,
  target,
  upgrade,
  onClose,
}: {
  view: SpyriaVersionView
  target: string
  upgrade: () => Promise<unknown>
  onClose: () => void
}) => {
  const { errorMessage, isPending, run } = useGuardedAction()
  const failedUpgrade = view.upgrade?.state === 'failed' ? view.upgrade : null
  return (
    <Dialog label={`Upgrade to ${target}`} closeLabel="Cancel" onClose={onClose}>
      {failedUpgrade && (
        <p role="alert" className="text-sm text-muted">
          The upgrade to {failedUpgrade.to} did not finish, so Spyria {failedUpgrade.from} runs. {failedUpgrade.message}
        </p>
      )}
      <p className="text-sm text-muted">
        Spyria {view.version} runs here.{' '}
        {view.latest && (
          <a className={inlineActionClass} href={view.latest.notesUrl} target="_blank" rel="noreferrer">
            What changed in {target}
          </a>
        )}
      </p>
      {view.upgrader ? (
        <>
          <p className="text-sm text-muted">
            Spyria is unavailable for a few minutes, for every workspace on it, and running agent turns stop.{' '}
            {view.upgrader === 'cloud'
              ? `If ${target} does not start, Spyria ${view.version} keeps running.`
              : `It backs up its databases first, and goes back to ${view.version} with them if ${target} does not start.`}
          </p>
          <button
            type="button"
            className={buttonClass}
            disabled={isPending}
            onClick={async () => {
              if (await run(upgrade)) onClose()
            }}
          >
            Upgrade
          </button>
        </>
      ) : (
        <p className="text-sm text-muted">
          To upgrade, run <code className="font-mono text-xs">spyria upgrade</code>, or{' '}
          <code className="font-mono text-xs">spyria setup --cloud</code> for a cloud install, on the machine that
          installed it.
        </p>
      )}
      <ErrorMessage message={errorMessage} />
    </Dialog>
  )
}

const useSpyriaVersion = (workspaceId: WorkspaceId) => {
  const commands = useWorkspaceCommands()
  const [view, setView] = useState<SpyriaVersionView | null>(null)
  const [requested, setRequested] = useState<string | null>(null)
  const isUpgrading = requested !== null || view?.upgrade?.state === 'running'
  const runningVersion = view?.version
  useEffect(() => {
    commands.readSpyriaVersion({ workspaceId }).then(setView, () => setView(null))
  }, [commands, workspaceId])
  useEffect(() => {
    if (!isUpgrading) return
    const timer = setInterval(async () => {
      const latest = await commands.readSpyriaVersion({ workspaceId }).catch(() => null)
      if (!latest) return
      if (latest.version !== runningVersion) return location.reload()
      setView(latest)
      if (latest.upgrade?.state !== 'running' && latest.upgrade?.to === requested) setRequested(null)
    }, pollMilliseconds)
    return () => clearInterval(timer)
  }, [commands, workspaceId, isUpgrading, requested, runningVersion])
  const upgradeTo = async (version: string) => {
    await commands.upgradeSpyria({ workspaceId, version })
    setRequested(version)
  }
  return { view, isUpgrading, upgradingTo: requested ?? view?.upgrade?.to, upgradeTo }
}

export const SpyriaVersion = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const { view, isUpgrading, upgradingTo, upgradeTo } = useSpyriaVersion(workspaceId)
  const [isConfirming, setConfirming] = useState(false)
  if (!view) return null
  const target = view.isUpgradeAvailable ? view.latest?.version : undefined
  return (
    <section aria-label="Spyria version" className="flex items-center gap-2 px-2 text-xs text-muted">
      <span className="truncate">Spyria {view.version}</span>
      {isUpgrading ? (
        <span role="status" className="truncate">
          Upgrading to {upgradingTo}…
        </span>
      ) : (
        target && (
          <button
            type="button"
            className={`${inlineActionClass} flex shrink-0 items-center gap-1`}
            onClick={() => setConfirming(true)}
          >
            {view.upgrade?.state === 'failed' && <CircleAlert aria-hidden className="size-3.5" />}
            Upgrade to {target}
          </button>
        )
      )}
      {isConfirming && target && (
        <UpgradeDialog
          view={view}
          target={target}
          upgrade={() => upgradeTo(target)}
          onClose={() => setConfirming(false)}
        />
      )}
    </section>
  )
}
