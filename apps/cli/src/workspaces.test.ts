import { afterAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parseFlags } from './flags.ts'
import { workspaceLinkKeyOf } from './workspace-link.ts'
import {
  archiveCountsOf,
  type InstanceWorkspace,
  removeWorkspace,
  workspaceLinesOf,
  workspaceRemovalOf,
} from './workspaces.ts'

const work = mkdtempSync(join(tmpdir(), 'spyria-workspaces-'))
afterAll(() => rmSync(work, { recursive: true, force: true }))
const settings = { origin: 'https://spyria.example.com', key: workspaceLinkKeyOf('integration-test-secret') }
const umbrella: InstanceWorkspace = {
  id: 'w-umbrella',
  name: 'Umbrella',
  createdAt: '2026-12-01T08:00:00.000Z',
  memberCount: 12,
  signIn: 'oidc',
  signInIssuer: 'https://idp.umbrella.com/realms/staff',
  claimedDomains: ['umbrella.com', 'umbrella.org'],
  isBeingRemoved: false,
  machineHours: 12.46,
  plan: 'enterprise',
  includedRuntimeHours: { small: 400, medium: 100, large: 20 },
  createdThrough: 'first-workspace',
}
const stark: InstanceWorkspace = {
  ...umbrella,
  id: 'w-stark',
  name: 'Stark',
  memberCount: 1,
  signIn: 'account',
  signInIssuer: null,
  claimedDomains: [],
  isBeingRemoved: true,
  machineHours: undefined,
  plan: undefined,
  createdThrough: undefined,
}
const wayne: InstanceWorkspace = {
  ...umbrella,
  id: 'w-wayne',
  name: 'Wayne',
  claimedDomains: [],
  isSuspended: true,
  plan: 'grandfathered',
  includedRuntimeHours: null,
  createdThrough: 'operator-link',
}
const olive: InstanceWorkspace = {
  ...umbrella,
  id: 'w-olive',
  name: 'Olive',
  memberCount: 1,
  signIn: 'account',
  signInIssuer: null,
  claimedDomains: [],
  machineHours: 0,
  plan: 'starter',
  includedRuntimeHours: null,
  createdThrough: 'self-serve',
}
const contract = Buffer.from('the signed contract of Umbrella and its scans')
const exported: Record<string, Record<string, unknown>[]> = {
  member: [{ user_id: 'u-ada', email: 'ada@umbrella.com', role: 'admin' }, { user_id: 'u-bob' }],
  chat: [{ id: 'c-general' }],
  event: [{ id: 'e-1' }, { id: 'e-2' }, { id: 'e-3' }],
  workspace_event: [],
  file: [
    {
      id: 'f-contract',
      name: 'contract.pdf',
      bytes: contract.length,
      chunks: 2,
      sha256: createHash('sha256').update(contract).digest('hex'),
    },
  ],
}
const chunks = [contract.subarray(0, 20), contract.subarray(20)]
const counts = { member: 2, chat: 1, event: 3, workspace_event: 0, file: 1, file_chunk: 2 }
const pageRows = 2
const purgeAtOfServer = '2026-12-17T10:06:00.000Z'
const workspacePath = '/operator/workspaces/w-umbrella'
type Fault = 'unreachable' | 'altered_chunk' | 'counts_more' | 'workspace_purge_started' | 'workspace_not_closed'

const fakeServer = ({
  fault,
  stoppingPolls = 0,
  failingRequests = 0,
  purgeRefusal,
}: {
  fault?: Fault
  stoppingPolls?: number
  failingRequests?: number
  purgeRefusal?: string
} = {}) => {
  const requests: string[] = []
  const waits: number[] = []
  let stopping = stoppingPolls
  let failing = failingRequests
  const refused = (error: string) => Response.json({ error }, { status: 409 })
  const fetcher = async (url: string, init: RequestInit) => {
    const { pathname, search, searchParams } = new URL(url)
    requests.push(`${init.method} ${pathname}${search}${init.body ? ` ${init.body}` : ''}`)
    if (pathname === '/operator/workspaces') return Response.json({ workspaces: [umbrella, stark] })
    if (pathname.endsWith('/close')) return Response.json({ status: 'closed' })
    if (pathname.endsWith('/purge'))
      return purgeRefusal
        ? refused(purgeRefusal)
        : Response.json({ status: 'purging', releasedDomains: umbrella.claimedDomains, purgeAt: purgeAtOfServer })
    if (fault === 'workspace_purge_started' || fault === 'workspace_not_closed') return refused(fault)
    if (stopping-- > 0) return refused('workspace_still_stopping')
    if (failing-- > 0) throw new TypeError('connection reset')
    if (pathname.endsWith('/manifest'))
      return Response.json({
        format: 1,
        workspace: { id: 'w-umbrella', name: 'Umbrella' },
        counts: fault === 'counts_more' ? { ...counts, event: 4 } : counts,
      })
    if (pathname.endsWith('/records')) {
      const records = exported[searchParams.get('kind') ?? ''] ?? []
      const start = Number(searchParams.get('after') || 0)
      const next = start + pageRows < records.length ? String(start + pageRows) : null
      return Response.json({ records: records.slice(start, start + pageRows), next })
    }
    if (fault === 'unreachable') throw new TypeError('connection reset')
    const chunk = Buffer.from(chunks[Number(pathname.split('/').at(-1))] ?? [])
    if (fault === 'altered_chunk') chunk[0] = 0
    return new Response(chunk)
  }
  return { requests, waits, fetcher, wait: async (milliseconds: number) => void waits.push(milliseconds) }
}
const recordsIn = async (path: string) =>
  new TextDecoder()
    .decode(Bun.gunzipSync(await Bun.file(path).bytes()))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string } & Record<string, unknown>)
const archiveReferenceOf = (path: string) => ({
  file: basename(path),
  bytes: statSync(path).size,
  sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
})
const archiveOfRecords = (...records: object[]) =>
  new Blob([Bun.gzipSync(new TextEncoder().encode(records.map((record) => `${JSON.stringify(record)}\n`).join('')))])

test('workspace-remove takes one workspace id, and archives it in the current folder unless --archive says where', () => {
  const now = new Date('2026-12-17T10:00:00Z')
  expect(workspaceRemovalOf(parseFlags(['workspace-remove', 'w-umbrella']), now)).toEqual({
    workspaceId: 'w-umbrella',
    archivePath: resolve('spyria-workspace-w-umbrella-2026-12-17.ndjson.gz'),
  })
  expect(
    workspaceRemovalOf(
      parseFlags(['workspace-remove', 'w-umbrella', '--archive', '/backups/umbrella.gz', '--cloud', 'aws']),
      now,
    ),
  ).toEqual({ workspaceId: 'w-umbrella', archivePath: '/backups/umbrella.gz' })
  for (const given of [['workspace-remove'], ['workspace-remove', 'w-umbrella', 'w-stark']])
    expect(() => workspaceRemovalOf(parseFlags(given), now)).toThrow(
      'spyria workspace-remove takes the id of one workspace, as spyria workspaces lists it',
    )
})

test('the workspace list shows metadata only: id, name with whether it is being deleted or suspended, creation day, how it was created, members, sign-in, plan, machine hours this month, nothing from a server older than them, and claimed domains', () => {
  expect(workspaceLinesOf([umbrella, stark, wayne, olive])).toEqual([
    'Id          Name                   Created     Created through  Members  Sign-in                  Plan                                                                  Machine hours this month  Claimed domains',
    'w-umbrella  Umbrella               2026-12-01  First workspace  12       OIDC (idp.umbrella.com)  Enterprise, 400 small, 100 medium and 20 large runtime hours a month  12.5 h                    umbrella.com, umbrella.org',
    'w-stark     Stark (being deleted)  2026-12-01  -                1        Their own accounts       -                                                                     -                         -',
    'w-wayne     Wayne (suspended)      2026-12-01  Workspace link   12       OIDC (idp.umbrella.com)  Grandfathered                                                         12.5 h                    -',
    'w-olive     Olive                  2026-12-01  Self-serve       1        Their own accounts       Starter                                                               0 h                       -',
  ])
  expect(workspaceLinesOf([])).toEqual(['This Spyria has no workspace yet'])
})

test('removing a workspace asks for its name, closes it, waits for its runtimes, exports it page by page to a file only its owner reads, then has it purged with its counts', async () => {
  const { requests, waits, fetcher, wait } = fakeServer({ stoppingPolls: 2, failingRequests: 1 })
  const archivePath = join(work, 'umbrella.ndjson.gz')
  const reported: string[] = []
  const questions: string[] = []
  const removal = await removeWorkspace(
    settings,
    { workspaceId: 'w-umbrella', archivePath },
    {
      fetcher,
      wait,
      confirmedName: (question) => {
        questions.push(question)
        return ' Umbrella '
      },
      report: (line) => reported.push(line),
    },
  )
  expect(removal).toEqual({
    name: 'Umbrella',
    releasedDomains: ['umbrella.com', 'umbrella.org'],
    purgeAt: purgeAtOfServer,
    archive: archiveReferenceOf(archivePath),
  })
  expect(questions).toEqual(['Type the workspace name, Umbrella, to remove it'])
  expect(requests).toEqual([
    'GET /operator/workspaces',
    `POST ${workspacePath}/close {"name":"Umbrella"}`,
    `GET ${workspacePath}/archive/manifest`,
    `GET ${workspacePath}/archive/manifest`,
    `GET ${workspacePath}/archive/manifest`,
    `GET ${workspacePath}/archive/manifest`,
    `GET ${workspacePath}/archive/records?kind=member&after=`,
    `GET ${workspacePath}/archive/records?kind=chat&after=`,
    `GET ${workspacePath}/archive/records?kind=event&after=`,
    `GET ${workspacePath}/archive/records?kind=event&after=2`,
    `GET ${workspacePath}/archive/records?kind=workspace_event&after=`,
    `GET ${workspacePath}/archive/records?kind=file&after=`,
    `GET ${workspacePath}/archive/files/f-contract/chunks/0`,
    `GET ${workspacePath}/archive/files/f-contract/chunks/1`,
    `POST ${workspacePath}/purge ${JSON.stringify({ name: 'Umbrella', counts, archive: archiveReferenceOf(archivePath) })}`,
  ])
  expect(waits).toEqual([15_000, 15_000, 1_000])
  expect(reported).toEqual([
    `Umbrella has 12 members and claims umbrella.com, umbrella.org. Removing it closes it to its members and stops its runtimes, exports it to ${archivePath}, then erases it from this Spyria for good and releases its domains.`,
    'Closed Umbrella: its members are signed out and its runtimes stop',
    'Waiting for its runtimes to stop before exporting it, which takes up to 6 minutes',
    `Exported 2 members, 1 chats, 3 events, 0 workspace events, 1 files to ${archivePath}`,
  ])
  expect(statSync(archivePath).mode & 0o777).toBe(0o600)
  const records = await recordsIn(archivePath)
  expect(records[0]).toMatchObject({ kind: 'archive', format: 1, workspace_id: 'w-umbrella' })
  expect(records.at(-1)).toEqual({ kind: 'archive_end', counts })
  expect(records.filter(({ kind }) => kind === 'member')).toEqual([
    { kind: 'member', user_id: 'u-ada', email: 'ada@umbrella.com', role: 'admin' },
    { kind: 'member', user_id: 'u-bob' },
  ])
  const content = records
    .filter(({ kind }) => kind === 'file_chunk')
    .map(({ content_base64 }) => Buffer.from(String(content_base64), 'base64'))
  expect(Buffer.concat(content).equals(contract)).toBe(true)
  expect(await archiveCountsOf(Bun.file(archivePath).stream())).toEqual(counts)
})

test('a wrong name, an unknown id or an existing archive file removes nothing and exports nothing', async () => {
  const { requests, fetcher } = fakeServer()
  const archivePath = join(work, 'refused.ndjson.gz')
  const refusalOf = (workspaceId: string, typed: string, path = archivePath) =>
    removeWorkspace(
      settings,
      { workspaceId, archivePath: path },
      { fetcher, confirmedName: () => typed, report: () => undefined },
    ).catch((error: Error) => error.message)
  expect(await refusalOf('w-umbrella', 'umbrella')).toBe('That is not Umbrella: nothing was exported or removed')
  expect(await refusalOf('w-gone', 'Umbrella')).toBe(
    'This Spyria has no workspace w-gone: spyria workspaces lists them',
  )
  const existing = join(work, 'existing.gz')
  await Bun.write(existing, 'kept')
  expect(await refusalOf('w-umbrella', 'Umbrella', existing)).toBe(
    `${existing} already exists: pass --archive with another path`,
  )
  expect(await Bun.file(existing).text()).toBe('kept')
  expect(requests.filter((request) => request !== 'GET /operator/workspaces')).toEqual([])
  expect(existsSync(archivePath)).toBe(false)
})

test('an export that fails, sends a file unlike its hash, or fewer records than counted leaves the workspace closed but not purged, and no archive behind', async () => {
  const failures = {
    unreachable: `${settings.origin} does not answer: check that Spyria runs, then try again`,
    altered_chunk: 'The content of file f-contract does not match the hash the server gave',
    counts_more: 'The server sent fewer or more records than it counts',
  } as const
  for (const [fault, reason] of Object.entries(failures) as [Fault, string][]) {
    const { requests, waits, fetcher, wait } = fakeServer({ fault })
    const folder = mkdtempSync(join(work, 'cut-'))
    const message = await removeWorkspace(
      settings,
      { workspaceId: 'w-umbrella', archivePath: join(folder, 'umbrella.ndjson.gz') },
      { fetcher, wait, confirmedName: () => 'Umbrella', report: () => undefined },
    ).catch((error: Error) => error.message)
    expect(message).toStartWith(
      'The export failed: the workspace is closed, but nothing is erased and no domain is released. Run spyria workspace-remove again to retry the export.',
    )
    expect(message).toEndWith(reason)
    expect(waits).toEqual(fault === 'unreachable' ? [1_000, 5_000, 15_000, 30_000, 60_000] : [])
    expect(requests.filter((request) => request.startsWith('POST'))).toEqual([
      `POST ${workspacePath}/close {"name":"Umbrella"}`,
    ])
    expect(readdirSync(folder)).toEqual([])
  }
})

test('an export or purge the server refuses says why, without advising a retry that cannot succeed, and erases nothing', async () => {
  const refusals = [
    [
      { fault: 'workspace_purge_started' },
      'Its erase has already started, so it can no longer be exported: nothing more can be done from here',
    ],
    [
      { fault: 'workspace_not_closed' },
      'It was reopened after it was closed, so it was neither exported nor erased: run spyria workspace-remove again to remove it',
    ],
    [
      { purgeRefusal: 'archive_incomplete' },
      'The server holds other records than the archive, so nothing was erased and no domain was released: run spyria workspace-remove again with another --archive',
    ],
  ] as const
  for (const [server, message] of refusals) {
    const { requests, fetcher, wait } = fakeServer(server)
    const folder = mkdtempSync(join(work, 'refused-'))
    expect(
      await removeWorkspace(
        settings,
        { workspaceId: 'w-umbrella', archivePath: join(folder, 'umbrella.ndjson.gz') },
        { fetcher, wait, confirmedName: () => 'Umbrella', report: () => undefined },
      ).catch((error: Error) => error.message),
    ).toBe(message)
    expect(requests.some((request) => request.includes('/purge'))).toBe('purgeRefusal' in server)
    expect(readdirSync(folder)).toEqual('purgeRefusal' in server ? ['umbrella.ndjson.gz'] : [])
  }
})

test('a runtime that never stops ends the wait after 15 minutes without exporting or erasing anything', async () => {
  const { requests, waits, fetcher, wait } = fakeServer({ stoppingPolls: 1_000 })
  const message = await removeWorkspace(
    settings,
    { workspaceId: 'w-umbrella', archivePath: join(mkdtempSync(join(work, 'stopping-')), 'umbrella.ndjson.gz') },
    { fetcher, wait, confirmedName: () => 'Umbrella', report: () => undefined },
  ).catch((error: Error) => error.message)
  expect(message).toEndWith('Its runtimes have not stopped after 15 minutes')
  expect(waits.reduce((total, milliseconds) => total + milliseconds, 0)).toBe(15 * 60 * 1000)
  expect(requests.some((request) => request.includes('/records') || request.includes('/purge'))).toBe(false)
})

test('an archive is complete only when it ends with counts matching its records', async () => {
  const end = { kind: 'archive_end', counts }
  const records = [
    { kind: 'archive' },
    { kind: 'workspace' },
    ...Object.entries(counts).flatMap(([kind, count]) => Array.from({ length: count }, () => ({ kind }))),
  ]
  expect(await archiveCountsOf(archiveOfRecords(...records, end).stream())).toEqual(counts)
  for (const incomplete of [
    records,
    [...records.slice(0, -1), end],
    [...records, end, { kind: 'member' }],
    [...records.slice(1), end],
    [...records, { kind: 'archive_end', counts: { ...counts, event: 2 } }],
  ])
    expect(
      await archiveCountsOf(archiveOfRecords(...incomplete).stream()).catch((error: Error) => error.message),
    ).toMatch(/^The archive (is incomplete|goes on after its end)$/)
})
