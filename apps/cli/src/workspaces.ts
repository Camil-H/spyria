import { createHash } from 'node:crypto'
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { Flags } from './flags.ts'
import { type Fetcher, type OperatorSettings, requestOperator } from './operator-api.ts'
import { type IncludedRuntimeHours, planDescriptionOf } from './plan-description.ts'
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
  isSuspended?: boolean
  machineHours?: number
  plan?: string
  includedRuntimeHours?: IncludedRuntimeHours | null
  createdThrough?: 'first-workspace' | 'operator-link' | 'self-serve'
}
export type WorkspaceRemovalRequest = { workspaceId: string; archivePath: string }
export type ArchiveCounts = Record<string, number>
export type ArchiveReference = { file: string; bytes: number; sha256: string }
type Wait = (milliseconds: number) => Promise<unknown>
type RemovalSteps = {
  fetcher?: Fetcher
  wait?: Wait
  confirmedName: (question: string) => string
  report: (line: string) => void
}

const signInNames = { account: 'Their own accounts', google: 'Google', microsoft: 'Microsoft', oidc: 'OIDC' }
const creationNames = {
  'first-workspace': 'First workspace',
  'operator-link': 'Workspace link',
  'self-serve': 'Self-serve',
}
const archiveKindNames: Record<string, string> = {
  member: 'members',
  chat: 'chats',
  event: 'events',
  workspace_event: 'workspace events',
  file: 'files',
}

export const workspaceIdOf = ({ positionals }: Flags) => {
  const [command, workspaceId, ...rest] = positionals
  if (!workspaceId || rest.length > 0)
    throw new Error(`spyria ${command} takes the id of one workspace, as spyria workspaces lists it`)
  return workspaceId
}

export const workspaceRemovalOf = (flags: Flags, now = new Date()): WorkspaceRemovalRequest => {
  const workspaceId = workspaceIdOf(flags)
  const day = now.toISOString().slice(0, 10)
  return {
    workspaceId,
    archivePath: resolve(flags.values.archive ?? `spyria-workspace-${workspaceId}-${day}.ndjson.gz`),
  }
}

export const listWorkspaces = async (settings: OperatorSettings, fetcher: Fetcher = fetch) => {
  const response = await requestOperator(settings, { method: 'GET', path: '/operator/workspaces' }, fetcher)
  return ((await response.json()) as { workspaces: InstanceWorkspace[] }).workspaces
}

export const workspaceOf = async (settings: OperatorSettings, workspaceId: string, fetcher: Fetcher = fetch) => {
  const workspace = (await listWorkspaces(settings, fetcher)).find(({ id }) => id === workspaceId)
  if (!workspace) throw new Error(`This Spyria has no workspace ${workspaceId}: spyria workspaces lists them`)
  return workspace
}

export const workspacePathOf = (workspaceId: string) => `/operator/workspaces/${encodeURIComponent(workspaceId)}`

const signInOf = ({ signIn, signInIssuer }: InstanceWorkspace) => {
  const host = signInIssuer ? URL.parse(signInIssuer)?.host : undefined
  return signIn === 'oidc' && host ? `OIDC (${host})` : signInNames[signIn]
}

const nameWithStateOf = ({ name, isBeingRemoved, isSuspended }: InstanceWorkspace) => {
  if (isBeingRemoved) return `${name} (being deleted)`
  return isSuspended ? `${name} (suspended)` : name
}

const machineHoursOf = ({ machineHours }: InstanceWorkspace) =>
  typeof machineHours === 'number' ? `${Math.round(machineHours * 10) / 10} h` : '-'

export const workspaceLinesOf = (workspaces: readonly InstanceWorkspace[]) => {
  if (workspaces.length === 0) return ['This Spyria has no workspace yet']
  return tableLinesOf(
    [
      'Id',
      'Name',
      'Created',
      'Created through',
      'Members',
      'Sign-in',
      'Plan',
      'Machine hours this month',
      'Claimed domains',
    ],
    workspaces.map((workspace) => [
      workspace.id,
      nameWithStateOf(workspace),
      workspace.createdAt.slice(0, 10),
      workspace.createdThrough ? creationNames[workspace.createdThrough] : '-',
      String(workspace.memberCount),
      signInOf(workspace),
      workspace.plan ? planDescriptionOf(workspace.plan, workspace.includedRuntimeHours) : '-',
      machineHoursOf(workspace),
      workspace.claimedDomains.join(', ') || '-',
    ]),
  )
}

const countedKinds = [...Object.keys(archiveKindNames), 'file_chunk']

const isSameCounts = (first: ArchiveCounts, second: ArchiveCounts) =>
  countedKinds.every((kind) => (first[kind] ?? 0) === (second[kind] ?? 0))

export const archiveCountsOf = async (archive: ReadableStream<BufferSource>) => {
  const counts: ArchiveCounts = {}
  let pending = ''
  let end: { counts?: ArchiveCounts } | undefined
  const count = (line: string) => {
    if (line === '') return
    if (end) throw new Error('The archive goes on after its end')
    const record = JSON.parse(line) as { kind: string; counts?: ArchiveCounts }
    if (record.kind === 'archive_end') end = record
    else counts[record.kind] = (counts[record.kind] ?? 0) + 1
  }
  for await (const text of archive.pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream())) {
    const lines = (pending + text).split('\n')
    pending = lines.pop() ?? ''
    lines.forEach(count)
  }
  count(pending)
  if (counts.archive !== 1 || counts.workspace !== 1 || !end?.counts || !isSameCounts(counts, end.counts))
    throw new Error('The archive is incomplete')
  return Object.fromEntries(countedKinds.map((kind) => [kind, counts[kind] ?? 0]))
}

const archiveSummaryOf = (counts: ArchiveCounts) =>
  Object.entries(archiveKindNames)
    .map(([kind, name]) => `${counts[kind] ?? 0} ${name}`)
    .join(', ')

class ExportRefused extends Error {}
class ExportStillStopping extends Error {}

type Exporter = { settings: OperatorSettings; workspacePath: string; fetcher: Fetcher; wait: Wait }
type ArchiveManifest = { format: number; workspace: Record<string, unknown>; counts: ArchiveCounts }
type ArchivePage = { records: Record<string, unknown>[]; next: string | null }
type ArchivedFile = { id: string; bytes: number; chunks: number; sha256: string }
type ArchiveRecord = { kind: string } & Record<string, unknown>

const retryDelaysMilliseconds = [1_000, 5_000, 15_000, 30_000, 60_000]
const stoppingPollMilliseconds = 15_000
const stoppingPolls = 60
const encoder = new TextEncoder()

const exportRefusals: Record<string, string> = {
  workspace_purge_started:
    'Its erase has already started, so it can no longer be exported: nothing more can be done from here',
  workspace_not_closed:
    'It was reopened after it was closed, so it was neither exported nor erased: run spyria workspace-remove again to remove it',
}

const readExport = async <Read>(
  { settings, fetcher, wait }: Exporter,
  path: string,
  read: (response: Response) => Promise<Read>,
): Promise<Read> => {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await requestOperator(settings, { method: 'GET', path }, fetcher, [409])
      if (response.status !== 409) return await read(response)
      const { error = '' } = (await response.json().catch(() => ({}))) as { error?: string }
      if (error === 'workspace_still_stopping') throw new ExportStillStopping()
      throw new ExportRefused(
        exportRefusals[error] ?? `The export was refused (${error || 'no reason given'}): try again`,
      )
    } catch (error) {
      const delay = retryDelaysMilliseconds[attempt]
      if (error instanceof ExportRefused || error instanceof ExportStillStopping || delay === undefined) throw error
      await wait(delay)
    }
  }
}

const manifestOf = async (exporter: Exporter, report: (line: string) => void) => {
  for (let poll = 0; ; poll++) {
    try {
      return await readExport(
        exporter,
        `${exporter.workspacePath}/archive/manifest`,
        (response) => response.json() as Promise<ArchiveManifest>,
      )
    } catch (error) {
      if (!(error instanceof ExportStillStopping)) throw error
      if (poll === 0) report('Waiting for its runtimes to stop before exporting it, which takes up to 6 minutes')
      if (poll === stoppingPolls) throw new Error('Its runtimes have not stopped after 15 minutes')
      await exporter.wait(stoppingPollMilliseconds)
    }
  }
}

const fileChunkRecordsOf = async function* (exporter: Exporter, file: ArchivedFile) {
  const hash = createHash('sha256')
  let bytes = 0
  for (let index = 0; index < file.chunks; index++) {
    const path = `${exporter.workspacePath}/archive/files/${encodeURIComponent(file.id)}/chunks/${index}`
    const chunk = Buffer.from(await readExport(exporter, path, (response) => response.arrayBuffer()))
    hash.update(chunk)
    bytes += chunk.length
    yield { kind: 'file_chunk', file_id: file.id, index, content_base64: chunk.toString('base64') }
  }
  if (bytes !== file.bytes || hash.digest('hex') !== file.sha256)
    throw new Error(`The content of file ${file.id} does not match the hash the server gave`)
}

const archiveRecordsOf = async function* (
  exporter: Exporter,
  manifest: ArchiveManifest,
  workspaceId: string,
): AsyncGenerator<ArchiveRecord> {
  const counts: ArchiveCounts = {}
  yield { kind: 'archive', format: manifest.format, workspace_id: workspaceId, exported_at: new Date().toISOString() }
  yield { kind: 'workspace', ...manifest.workspace }
  for (const kind of Object.keys(archiveKindNames)) {
    let after: string | null = ''
    while (after !== null) {
      const query = new URLSearchParams({ kind, after })
      const page: ArchivePage = await readExport(
        exporter,
        `${exporter.workspacePath}/archive/records?${query}`,
        (response) => response.json() as Promise<ArchivePage>,
      )
      for (const record of page.records) {
        counts[kind] = (counts[kind] ?? 0) + 1
        yield { kind, ...record }
        if (kind !== 'file') continue
        for await (const chunk of fileChunkRecordsOf(exporter, record as ArchivedFile)) {
          counts.file_chunk = (counts.file_chunk ?? 0) + 1
          yield chunk
        }
      }
      after = page.next
    }
  }
  if (!isSameCounts(counts, manifest.counts)) throw new Error('The server sent fewer or more records than it counts')
  yield { kind: 'archive_end', counts: manifest.counts }
}

const archiveStreamOf = (records: AsyncIterator<ArchiveRecord>) =>
  new Response(
    new ReadableStream<BufferSource>({
      pull: async (controller) => {
        const { done, value } = await records.next()
        if (done) controller.close()
        else controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`))
      },
      cancel: async () => {
        await records.return?.(undefined)
      },
    }).pipeThrough(new CompressionStream('gzip')),
  )

const writeArchive = async (
  exporter: Exporter,
  { workspaceId, archivePath }: WorkspaceRemovalRequest,
  report: (line: string) => void,
) => {
  const partialPath = `${archivePath}.partial`
  try {
    const manifest = await manifestOf(exporter, report)
    writeFileSync(partialPath, '', { mode: 0o600 })
    await Bun.write(partialPath, archiveStreamOf(archiveRecordsOf(exporter, manifest, workspaceId)))
    const counts = await archiveCountsOf(Bun.file(partialPath).stream())
    renameSync(partialPath, archivePath)
    return { counts, archive: await archiveReferenceOf(archivePath) }
  } catch (error) {
    rmSync(partialPath, { force: true })
    if (error instanceof ExportRefused) throw error
    throw new Error(
      `The export failed: the workspace is closed, but nothing is erased and no domain is released. Run spyria workspace-remove again to retry the export. ${(error as Error).message}`,
      { cause: error },
    )
  }
}

const archiveReferenceOf = async (path: string): Promise<ArchiveReference> => {
  const hash = createHash('sha256')
  for await (const chunk of Bun.file(path).stream()) hash.update(chunk)
  return { file: basename(path), bytes: Bun.file(path).size, sha256: hash.digest('hex') }
}

const purgeRefusals: Record<string, string> = {
  ...exportRefusals,
  archive_incomplete:
    'The server holds other records than the archive, so nothing was erased and no domain was released: run spyria workspace-remove again with another --archive',
}

const purgeWorkspace = async (
  exporter: Exporter,
  name: string,
  { counts, archive }: { counts: ArchiveCounts; archive: ArchiveReference },
) => {
  const response = await requestOperator(
    exporter.settings,
    { method: 'POST', path: `${exporter.workspacePath}/purge`, body: { name, counts, archive } },
    exporter.fetcher,
    [409],
  )
  const answer = (await response.json()) as { error?: string; releasedDomains: string[]; purgeAt: string }
  if (response.status === 409)
    throw new Error(purgeRefusals[answer.error ?? ''] ?? `The erase was refused (${answer.error ?? 'no reason given'})`)
  return answer
}

export const removeWorkspace = async (
  settings: OperatorSettings,
  request: WorkspaceRemovalRequest,
  { fetcher = fetch, wait = Bun.sleep, confirmedName, report }: RemovalSteps,
) => {
  const workspace = await workspaceOf(settings, request.workspaceId, fetcher)
  if (existsSync(request.archivePath))
    throw new Error(`${request.archivePath} already exists: pass --archive with another path`)
  report(
    `${workspace.name} has ${workspace.memberCount} member${workspace.memberCount === 1 ? '' : 's'}${workspace.claimedDomains.length > 0 ? ` and claims ${workspace.claimedDomains.join(', ')}` : ''}. Removing it closes it to its members and stops its runtimes, exports it to ${request.archivePath}, then erases it from this Spyria for good and releases its domains.`,
  )
  const typed = confirmedName(`Type the workspace name, ${workspace.name}, to remove it`).trim()
  if (typed !== workspace.name) throw new Error(`That is not ${workspace.name}: nothing was exported or removed`)
  const exporter = {
    settings,
    fetcher,
    wait,
    workspacePath: workspacePathOf(request.workspaceId),
  }
  await requestOperator(
    settings,
    { method: 'POST', path: `${exporter.workspacePath}/close`, body: { name: workspace.name } },
    fetcher,
  )
  report(`Closed ${workspace.name}: its members are signed out and its runtimes stop`)
  const written = await writeArchive(exporter, request, report)
  report(`Exported ${archiveSummaryOf(written.counts)} to ${request.archivePath}`)
  const { releasedDomains, purgeAt } = await purgeWorkspace(exporter, workspace.name, written)
  return { name: workspace.name, releasedDomains, purgeAt, archive: written.archive }
}
