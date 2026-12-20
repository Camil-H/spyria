import { type Fetcher, type OperatorSettings, requestOperator } from './operator-api.ts'
import { workspaceOf, workspacePathOf } from './workspaces.ts'

type SuspensionSteps = {
  fetcher?: Fetcher
  confirmedName: (question: string) => string
  report: (line: string) => void
}

const beingRemovedOf = (name: string, action: string) =>
  new Error(`${name} is being removed, so it cannot be ${action}: spyria workspace-remove finishes removing it`)

export const suspendWorkspace = async (
  settings: OperatorSettings,
  workspaceId: string,
  { fetcher = fetch, confirmedName, report }: SuspensionSteps,
) => {
  const { name, memberCount, isBeingRemoved, isSuspended } = await workspaceOf(settings, workspaceId, fetcher)
  if (isBeingRemoved) throw beingRemovedOf(name, 'suspended')
  if (isSuspended) return { name, isNewlySuspended: false }
  report(
    `Suspending ${name} signs out its ${memberCount} member${memberCount === 1 ? '' : 's'} and lets nobody sign in, stops its runtimes and the hosts this Spyria created for it, and holds its queued work. Nothing in it is erased: spyria workspace-resume turns it back on.`,
  )
  const typed = confirmedName(`Type the workspace name, ${name}, to suspend it`).trim()
  if (typed !== name) throw new Error(`That is not ${name}: nothing was suspended`)
  const response = await requestOperator(
    settings,
    { method: 'POST', path: `${workspacePathOf(workspaceId)}/suspend`, body: { name } },
    fetcher,
    [409],
  )
  if (response.status === 409) throw beingRemovedOf(name, 'suspended')
  const { status } = (await response.json()) as { status: string }
  return { name, isNewlySuspended: status === 'suspended' }
}

export const resumeWorkspace = async (settings: OperatorSettings, workspaceId: string, fetcher: Fetcher = fetch) => {
  const { name, isBeingRemoved } = await workspaceOf(settings, workspaceId, fetcher)
  if (isBeingRemoved) throw beingRemovedOf(name, 'turned back on')
  const response = await requestOperator(
    settings,
    { method: 'POST', path: `${workspacePathOf(workspaceId)}/resume`, body: { name } },
    fetcher,
    [409],
  )
  if (response.status === 409) throw beingRemovedOf(name, 'turned back on')
  const { status } = (await response.json()) as { status: string }
  return { name, wasSuspended: status === 'resumed' }
}
