import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Flags } from './flags.ts'
import { type Fetcher, type OperatorSettings, requestOperator } from './operator-api.ts'
import { tableLinesOf } from './terminal.ts'

export type InstanceWorkspace = {
  id: string
  name: string
  createdAt: string
  memberCount: number
  signIn: 'account' | 'google' | 'microsoft' | 'oidc'
  signInIssuer: string | null
  claimedDomains: string[]
  isBeingRemoved: boolean
}
export type WorkspaceRemovalRequest = { workspaceId: string; archivePath: string }
export type ArchiveCounts = Record<string, number>
type RemovalSteps = {
  fetcher?: Fetcher
  confirmedName: (question: string) => string
  report: (line: string) => void
}

const signInNames = { account: 'Their own accounts', google: 'Google', microsoft: 'Microsoft', oidc: 'OIDC' }
const archiveKindNames: Record<string, string> = {
  member: 'members',
  chat: 'chats',
  event: 'events',
  workspace_event: 'workspace events',
  file: 'files',
}

export const workspaceRemovalOf = ({ values, positionals }: Flags, now = new Date()): WorkspaceRemovalRequest => {
  const [, workspaceId, ...rest] = positionals
  if (!workspaceId || rest.length > 0)
    throw new Error('spyria workspace-remove takes the id of one workspace, as spyria workspaces lists it')
  const day = now.toISOString().slice(0, 10)
  return {
    workspaceId,
    archivePath: resolve(values.archive ?? `spyria-workspace-${workspaceId}-${day}.ndjson.gz`),
  }
}

export const listWorkspaces = async (settings: OperatorSettings, fetcher: Fetcher = fetch) => {
  const response = await requestOperator(settings, { method: 'GET', path: '/operator/workspaces' }, fetcher)
  return ((await response.json()) as { workspaces: InstanceWorkspace[] }).workspaces
}

const signInOf = ({ signIn, signInIssuer }: InstanceWorkspace) => {
  const host = signInIssuer ? URL.parse(signInIssuer)?.host : undefined
  return signIn === 'oidc' && host ? `OIDC (${host})` : signInNames[signIn]
}

export const workspaceLinesOf = (workspaces: readonly InstanceWorkspace[]) => {
  if (workspaces.length === 0) return ['This Spyria has no workspace yet']
  return tableLinesOf(
    ['Id', 'Name', 'Created', 'Members', 'Sign-in', 'Claimed domains'],
    workspaces.map((workspace) => [
      workspace.id,
      workspace.isBeingRemoved ? `${workspace.name} (being deleted)` : workspace.name,
      workspace.createdAt.slice(0, 10),
      String(workspace.memberCount),
      signInOf(workspace),
      workspace.claimedDomains.join(', ') || '-',
    ]),
  )
}

export const archiveCountsOf = async (archive: ReadableStream<BufferSource>) => {
  const counts: ArchiveCounts = {}
  let pending = ''
  let declaredChunks = 0
  const count = (line: string) => {
    if (line === '') return
    const { kind, chunks = 0 } = JSON.parse(line) as { kind: string; chunks?: number }
    counts[kind] = (counts[kind] ?? 0) + 1
    if (kind === 'file') declaredChunks += chunks
  }
  for await (const text of archive.pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream())) {
    const lines = (pending + text).split('\n')
    pending = lines.pop() ?? ''
    lines.forEach(count)
  }
  count(pending)
  if (counts.archive !== 1 || counts.workspace !== 1 || (counts.file_chunk ?? 0) !== declaredChunks)
    throw new Error('The archive is incomplete')
  return counts
}

const archiveSummaryOf = (counts: ArchiveCounts) =>
  Object.entries(archiveKindNames)
    .map(([kind, name]) => `${counts[kind] ?? 0} ${name}`)
    .join(', ')

class ExportRefused extends Error {}

const exportRefusals: Record<string, string> = {
  workspace_purge_started:
    'Its erase has already started, so it can no longer be exported: nothing more can be done from here',
  workspace_not_closed:
    'It was reopened after it was closed, so it was neither exported nor erased: run spyria workspace-remove again to remove it',
}

const archiveResponseOf = async (settings: OperatorSettings, workspaceId: string, fetcher: Fetcher) => {
  const response = await requestOperator(
    settings,
    { method: 'GET', path: `/operator/workspaces/${encodeURIComponent(workspaceId)}/archive` },
    fetcher,
    [409],
  )
  if (response.status !== 409) return response
  const { error = '' } = (await response.json().catch(() => ({}))) as { error?: string }
  throw new ExportRefused(exportRefusals[error] ?? `The export was refused (${error || 'no reason given'}): try again`)
}

const writeArchive = async (
  settings: OperatorSettings,
  { workspaceId, archivePath }: WorkspaceRemovalRequest,
  fetcher: Fetcher,
) => {
  const partialPath = `${archivePath}.partial`
  try {
    const response = await archiveResponseOf(settings, workspaceId, fetcher)
    writeFileSync(partialPath, '', { mode: 0o600 })
    await Bun.write(partialPath, response)
    const counts = await archiveCountsOf(Bun.file(partialPath).stream())
    renameSync(partialPath, archivePath)
    return counts
  } catch (error) {
    rmSync(partialPath, { force: true })
    if (error instanceof ExportRefused) throw error
    throw new Error(
      `The export failed: the workspace is closed, but nothing is erased and no domain is released. Run spyria workspace-remove again to retry the export. ${(error as Error).message}`,
      { cause: error },
    )
  }
}

export const removeWorkspace = async (
  settings: OperatorSettings,
  request: WorkspaceRemovalRequest,
  { fetcher = fetch, confirmedName, report }: RemovalSteps,
) => {
  const workspace = (await listWorkspaces(settings, fetcher)).find(({ id }) => id === request.workspaceId)
  if (!workspace) throw new Error(`This Spyria has no workspace ${request.workspaceId}: spyria workspaces lists them`)
  if (existsSync(request.archivePath))
    throw new Error(`${request.archivePath} already exists: pass --archive with another path`)
  report(
    `${workspace.name} has ${workspace.memberCount} member${workspace.memberCount === 1 ? '' : 's'}${workspace.claimedDomains.length > 0 ? ` and claims ${workspace.claimedDomains.join(', ')}` : ''}. Removing it closes it to its members and stops its runtimes, exports it to ${request.archivePath}, then erases it from this Spyria for good and releases its domains.`,
  )
  const typed = confirmedName(`Type the workspace name, ${workspace.name}, to remove it`).trim()
  if (typed !== workspace.name) throw new Error(`That is not ${workspace.name}: nothing was exported or removed`)
  const workspacePath = `/operator/workspaces/${encodeURIComponent(request.workspaceId)}`
  await requestOperator(
    settings,
    { method: 'POST', path: `${workspacePath}/close`, body: { name: workspace.name } },
    fetcher,
  )
  report(`Closed ${workspace.name}: its members are signed out and its runtimes stop`)
  const counts = await writeArchive(settings, request, fetcher)
  report(`Exported ${archiveSummaryOf(counts)} to ${request.archivePath}`)
  const response = await requestOperator(
    settings,
    { method: 'POST', path: `${workspacePath}/purge`, body: { name: workspace.name } },
    fetcher,
  )
  const { releasedDomains, purgeAt } = (await response.json()) as { releasedDomains: string[]; purgeAt: string }
  return { name: workspace.name, releasedDomains, purgeAt }
}
