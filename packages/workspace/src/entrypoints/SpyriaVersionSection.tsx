import type { WorkspaceId } from '@spyria/kernel'
import {
  buttonClass,
  cardClass,
  Dialog,
  ErrorMessage,
  failureMessageOf,
  inlineActionClass,
  LabelledSection,
  useGuardedAction,
} from '@spyria/ui'
import { useEffect, useState } from 'react'
import type { SpyriaUpgradeStatus, SpyriaVersionView } from '../domain/spyria-version.ts'
import { useWorkspaceCommands } from './providers.tsx'

const pollMilliseconds = 5000

const LastUpgrade = ({ upgrade }: { upgrade: SpyriaUpgradeStatus }) =>
  upgrade.state === 'failed' ? (
    <p role="alert" className="text-sm text-muted">
      The upgrade to {upgrade.to} did not finish, so Spyria {upgrade.from} runs. {upgrade.message}
    </p>
  ) : upgrade.state === 'succeeded' ? (
    <p className="text-sm text-muted">
      Upgraded from {upgrade.from} to {upgrade.to}.
    </p>
  ) : null

const ConfirmUpgradeDialog = ({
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
  return (
    <Dialog label={`Upgrade to ${target}`} closeLabel="Cancel" onClose={onClose}>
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
      <ErrorMessage message={errorMessage} />
    </Dialog>
  )
}

export const SpyriaVersionSection = ({ workspaceId }: { workspaceId: WorkspaceId }) => {
  const commands = useWorkspaceCommands()
  const [view, setView] = useState<SpyriaVersionView | null>(null)
  const [requested, setRequested] = useState<string | null>(null)
  const [isConfirming, setConfirming] = useState(false)
  const [loadFailure, setLoadFailure] = useState<string | null>(null)
  const isUpgrading = requested !== null || view?.upgrade?.state === 'running'
  const runningVersion = view?.version
  useEffect(() => {
    commands.readSpyriaVersion({ workspaceId }).then(setView, (error) => setLoadFailure(failureMessageOf(error)))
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
  if (!view)
    return (
      <LabelledSection title="Version">
        <ErrorMessage message={loadFailure} />
      </LabelledSection>
    )
  const target = view.isUpgradeAvailable ? view.latest?.version : undefined
  return (
    <LabelledSection title="Version">
      <div className={`${cardClass} flex flex-col gap-3 px-4 py-4 text-sm`}>
        <p>
          This Spyria runs <span className="font-medium">{view.version}</span>.
        </p>
        {view.latest && target ? (
          <p className="text-muted">
            {target} is available.{' '}
            <a className={inlineActionClass} href={view.latest.notesUrl} target="_blank" rel="noreferrer">
              What changed
            </a>
          </p>
        ) : (
          view.latest && <p className="text-muted">It is the latest release.</p>
        )}
        {isUpgrading ? (
          <p role="status" className="text-muted">
            Upgrading to {requested ?? view.upgrade?.to}. Spyria is unavailable for a few minutes; this page reloads
            when it is back.
          </p>
        ) : (
          target &&
          (view.upgrader ? (
            <button type="button" className={`${buttonClass} self-start`} onClick={() => setConfirming(true)}>
              Upgrade to {target}
            </button>
          ) : (
            <p className="text-muted">
              To upgrade, run <code className="font-mono text-xs">spyria upgrade</code>, or{' '}
              <code className="font-mono text-xs">spyria setup --cloud</code> for a cloud install, on the machine that
              installed it.
            </p>
          ))
        )}
        {view.upgrade && !isUpgrading && <LastUpgrade upgrade={view.upgrade} />}
      </div>
      {isConfirming && target && (
        <ConfirmUpgradeDialog
          view={view}
          target={target}
          upgrade={async () => {
            await commands.upgradeSpyria({ workspaceId, version: target })
            setRequested(target)
          }}
          onClose={() => setConfirming(false)}
        />
      )}
    </LabelledSection>
  )
}
