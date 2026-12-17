import { afterAll, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
}
const archiveOfRecords = (...records: object[]) =>
  Bun.gzipSync(new TextEncoder().encode(records.map((record) => `${JSON.stringify(record)}\n`).join('')))
const archiveOf = (...kinds: string[]) => archiveOfRecords(...kinds.map((kind) => ({ kind })))
const completeArchive = archiveOf('archive', 'workspace', 'member', 'member', 'chat', 'event', 'event', 'event', 'file')
const purgeAtOfServer = '2026-12-17T10:06:00.000Z'

const fakeServer = ({
  archive = completeArchive as
    | Uint8Array<ArrayBuffer>
    | 'unreachable'
    | 'workspace_purge_started'
    | 'workspace_not_closed',
} = {}) => {
  const requests: string[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname
    requests.push(`${init.method} ${path}${init.body ? ` ${init.body}` : ''}`)
    if (path === '/operator/workspaces') return Response.json({ workspaces: [umbrella, stark] })
    if (path.endsWith('/archive')) {
      if (archive === 'unreachable') throw new TypeError('connection reset')
      if (archive === 'workspace_purge_started' || archive === 'workspace_not_closed')
        return Response.json({ error: archive }, { status: 409 })
      return new Response(archive)
    }
    if (path.endsWith('/close')) return Response.json({ status: 'closed' })
    if (path.endsWith('/purge'))
      return Response.json({ status: 'purging', releasedDomains: umbrella.claimedDomains, purgeAt: purgeAtOfServer })
    return Response.json({}, { status: 404 })
  }
  return { requests, fetcher }
}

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

test('the workspace list shows metadata only: id, name, creation day, members, sign-in and claimed domains', () => {
  expect(workspaceLinesOf([umbrella, stark])).toEqual([
    'Id          Name                   Created     Members  Sign-in                  Claimed domains',
    'w-umbrella  Umbrella               2026-12-01  12       OIDC (idp.umbrella.com)  umbrella.com, umbrella.org',
    'w-stark     Stark (being deleted)  2026-12-01  1        Their own accounts       -',
  ])
  expect(workspaceLinesOf([])).toEqual(['This Spyria has no workspace yet'])
})

test('removing a workspace asks for its name, closes it, exports it to a file only its owner reads, then has it purged', async () => {
  const { requests, fetcher } = fakeServer()
  const archivePath = join(work, 'umbrella.ndjson.gz')
  const reported: string[] = []
  const questions: string[] = []
  const removal = await removeWorkspace(
    settings,
    { workspaceId: 'w-umbrella', archivePath },
    {
      fetcher,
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
  })
  expect(questions).toEqual(['Type the workspace name, Umbrella, to remove it'])
  expect(requests).toEqual([
    'GET /operator/workspaces',
    'POST /operator/workspaces/w-umbrella/close {"name":"Umbrella"}',
    'GET /operator/workspaces/w-umbrella/archive',
    'POST /operator/workspaces/w-umbrella/purge {"name":"Umbrella"}',
  ])
  expect(reported).toEqual([
    `Umbrella has 12 members and claims umbrella.com, umbrella.org. Removing it closes it to its members and stops its runtimes, exports it to ${archivePath}, then erases it from this Spyria for good and releases its domains.`,
    'Closed Umbrella: its members are signed out and its runtimes stop',
    `Exported 2 members, 1 chats, 3 events, 0 workspace events, 1 files to ${archivePath}`,
  ])
  expect(statSync(archivePath).mode & 0o777).toBe(0o600)
  expect(await archiveCountsOf(Bun.file(archivePath).stream())).toMatchObject({ member: 2, event: 3, file: 1 })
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

test('an export cut short or incomplete leaves the workspace closed but not purged, and no archive behind', async () => {
  const missingAChunk = archiveOfRecords(
    { kind: 'archive' },
    { kind: 'workspace' },
    { kind: 'file', chunks: 2 },
    { kind: 'file_chunk', index: 0 },
  )
  const refusedExports = [
    'unreachable',
    archiveOf('archive', 'member'),
    missingAChunk,
    completeArchive.slice(0, -12),
  ] as const
  for (const archive of refusedExports) {
    const { requests, fetcher } = fakeServer({ archive })
    const folder = mkdtempSync(join(work, 'cut-'))
    const message = await removeWorkspace(
      settings,
      { workspaceId: 'w-umbrella', archivePath: join(folder, 'umbrella.ndjson.gz') },
      { fetcher, confirmedName: () => 'Umbrella', report: () => undefined },
    ).catch((error: Error) => error.message)
    expect(message).toStartWith(
      'The export failed: the workspace is closed, but nothing is erased and no domain is released. Run spyria workspace-remove again to retry the export.',
    )
    expect(requests.filter((request) => request.startsWith('POST'))).toEqual([
      'POST /operator/workspaces/w-umbrella/close {"name":"Umbrella"}',
    ])
    expect(readdirSync(folder)).toEqual([])
  }
})

test('an export the server refuses says why, without advising a retry that cannot succeed, and sends no purge', async () => {
  const refusals = {
    workspace_purge_started:
      'Its erase has already started, so it can no longer be exported: nothing more can be done from here',
    workspace_not_closed:
      'It was reopened after it was closed, so it was neither exported nor erased: run spyria workspace-remove again to remove it',
  } as const
  for (const [archive, message] of Object.entries(refusals) as [keyof typeof refusals, string][]) {
    const { requests, fetcher } = fakeServer({ archive })
    const folder = mkdtempSync(join(work, 'refused-'))
    expect(
      await removeWorkspace(
        settings,
        { workspaceId: 'w-umbrella', archivePath: join(folder, 'umbrella.ndjson.gz') },
        { fetcher, confirmedName: () => 'Umbrella', report: () => undefined },
      ).catch((error: Error) => error.message),
    ).toBe(message)
    expect(requests.some((request) => request.includes('/purge'))).toBe(false)
    expect(readdirSync(folder)).toEqual([])
  }
})
