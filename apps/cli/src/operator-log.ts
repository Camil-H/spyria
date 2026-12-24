import { type Fetcher, type OperatorSettings, requestOperator } from './operator-api.ts'
import { type IncludedRuntimeHours, planDescriptionOf } from './plan-description.ts'
import { tableLinesOf } from './terminal.ts'
import type { ArchiveReference } from './workspaces.ts'

export type OperatorLogEntry = {
  action: 'closed' | 'exported' | 'removed' | 'erased' | 'suspended' | 'resumed' | 'plan_set' | 'self_serve_created'
  workspaceId: string
  workspaceName: string
  archive: ArchiveReference | null
  plan?: { plan: string; includedRuntimeHours: IncludedRuntimeHours | null } | null
  selfServe?: { email: string; asksForTeam: boolean } | null
  recordedAt: string
}

const actionNames: Record<OperatorLogEntry['action'], string> = {
  closed: 'Closed',
  exported: 'Exported',
  removed: 'Removed',
  erased: 'Erased',
  suspended: 'Suspended',
  resumed: 'Turned back on',
  plan_set: 'Plan set',
  self_serve_created: 'Created by sign-up',
}

export const listOperatorLog = async (settings: OperatorSettings, fetcher: Fetcher = fetch) => {
  const response = await requestOperator(settings, { method: 'GET', path: '/operator/log' }, fetcher)
  return ((await response.json()) as { entries: OperatorLogEntry[] }).entries
}

const detailsOf = ({ archive, plan, selfServe }: OperatorLogEntry) => {
  if (archive) return `${archive.file}, ${archive.bytes} bytes, SHA-256 ${archive.sha256}`
  if (selfServe) return `By ${selfServe.email}${selfServe.asksForTeam ? ', came for the Team plan' : ''}`
  return plan ? planDescriptionOf(plan.plan, plan.includedRuntimeHours) : '-'
}

export const operatorLogLinesOf = (entries: readonly OperatorLogEntry[]) => {
  if (entries.length === 0) return ['Nothing has been done to a workspace of this Spyria yet']
  return tableLinesOf(
    ['When (UTC)', 'Action', 'Workspace', 'Name', 'Details'],
    entries.map((entry) => [
      entry.recordedAt.slice(0, 19).replace('T', ' '),
      actionNames[entry.action] ?? entry.action,
      entry.workspaceId,
      entry.workspaceName,
      detailsOf(entry),
    ]),
  )
}
