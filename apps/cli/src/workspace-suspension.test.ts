import { expect, test } from 'bun:test'
import { parseFlags } from './flags.ts'
import { workspaceLinkKeyOf } from './workspace-link.ts'
import { resumeWorkspace, suspendWorkspace } from './workspace-suspension.ts'
import { type InstanceWorkspace, workspaceIdOf } from './workspaces.ts'

const settings = { origin: 'https://spyria.example.com', key: workspaceLinkKeyOf('integration-test-secret') }
const umbrella: InstanceWorkspace = {
  id: 'w-umbrella',
  name: 'Umbrella',
  createdAt: '2026-12-01T08:00:00.000Z',
  memberCount: 12,
  signIn: 'account',
  signInIssuer: null,
  claimedDomains: [],
  isBeingRemoved: false,
  isSuspended: false,
}

const fakeServer = (workspace: InstanceWorkspace, answer: Response = Response.json({ status: 'suspended' })) => {
  const requests: string[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url)
    requests.push(`${init.method} ${pathname}${init.body ? ` ${init.body}` : ''}`)
    if (pathname === '/operator/workspaces') return Response.json({ workspaces: [workspace] })
    return answer
  }
  return { requests, fetcher }
}

test('workspace-suspend and workspace-resume take the id of one workspace', () => {
  expect(workspaceIdOf(parseFlags(['workspace-suspend', 'w-umbrella', '--cloud', 'aws']))).toBe('w-umbrella')
  for (const given of [['workspace-resume'], ['workspace-resume', 'w-umbrella', 'w-stark']])
    expect(() => workspaceIdOf(parseFlags(given))).toThrow(
      'spyria workspace-resume takes the id of one workspace, as spyria workspaces lists it',
    )
})

test('suspending a workspace says what it does, asks for its name, then sends that name to suspend it', async () => {
  const { requests, fetcher } = fakeServer(umbrella)
  const reported: string[] = []
  const questions: string[] = []
  const suspension = await suspendWorkspace(settings, 'w-umbrella', {
    fetcher,
    confirmedName: (question) => {
      questions.push(question)
      return ' Umbrella '
    },
    report: (line) => reported.push(line),
  })
  expect(suspension).toEqual({ name: 'Umbrella', isNewlySuspended: true })
  expect(reported).toEqual([
    'Suspending Umbrella signs out its 12 members and lets nobody sign in, stops its runtimes and the hosts this Spyria created for it, and holds its queued work. Nothing in it is erased: spyria workspace-resume turns it back on.',
  ])
  expect(questions).toEqual(['Type the workspace name, Umbrella, to suspend it'])
  expect(requests).toEqual([
    'GET /operator/workspaces',
    'POST /operator/workspaces/w-umbrella/suspend {"name":"Umbrella"}',
  ])
})

test('a wrong name, a workspace already suspended or one being removed sends no suspension', async () => {
  const refusalOf = async (workspace: InstanceWorkspace, typed: string) => {
    const { requests, fetcher } = fakeServer(workspace)
    const outcome = await suspendWorkspace(settings, workspace.id, {
      fetcher,
      confirmedName: () => typed,
      report: () => undefined,
    }).catch((error: Error) => error.message)
    expect(requests).toEqual(['GET /operator/workspaces'])
    return outcome
  }
  expect(await refusalOf(umbrella, 'umbrella')).toBe('That is not Umbrella: nothing was suspended')
  expect(await refusalOf({ ...umbrella, isSuspended: true }, 'Umbrella')).toEqual({
    name: 'Umbrella',
    isNewlySuspended: false,
  })
  expect(await refusalOf({ ...umbrella, isBeingRemoved: true }, 'Umbrella')).toBe(
    'Umbrella is being removed, so it cannot be suspended: spyria workspace-remove finishes removing it',
  )
})

test('a workspace closed between the list and the suspension is refused with the same reason', async () => {
  const { fetcher } = fakeServer(umbrella, Response.json({ error: 'workspace_being_removed' }, { status: 409 }))
  expect(
    await suspendWorkspace(settings, 'w-umbrella', {
      fetcher,
      confirmedName: () => 'Umbrella',
      report: () => undefined,
    }).catch((error: Error) => error.message),
  ).toBe('Umbrella is being removed, so it cannot be suspended: spyria workspace-remove finishes removing it')
})

test('resuming a workspace sends its name and says whether it was suspended', async () => {
  const { requests, fetcher } = fakeServer({ ...umbrella, isSuspended: true }, Response.json({ status: 'resumed' }))
  expect(await resumeWorkspace(settings, 'w-umbrella', fetcher)).toEqual({ name: 'Umbrella', wasSuspended: true })
  expect(requests).toEqual([
    'GET /operator/workspaces',
    'POST /operator/workspaces/w-umbrella/resume {"name":"Umbrella"}',
  ])
  const notSuspended = fakeServer(umbrella, Response.json({ status: 'not_suspended' }))
  expect(await resumeWorkspace(settings, 'w-umbrella', notSuspended.fetcher)).toEqual({
    name: 'Umbrella',
    wasSuspended: false,
  })
  expect(await resumeWorkspace(settings, 'w-gone', fetcher).catch((error: Error) => error.message)).toBe(
    'This Spyria has no workspace w-gone: spyria workspaces lists them',
  )
})

test('a workspace being removed is not turned back on, whether the list or the server says so', async () => {
  const listed = fakeServer({ ...umbrella, isSuspended: true, isBeingRemoved: true })
  const message =
    'Umbrella is being removed, so it cannot be turned back on: spyria workspace-remove finishes removing it'
  expect(await resumeWorkspace(settings, 'w-umbrella', listed.fetcher).catch((error: Error) => error.message)).toBe(
    message,
  )
  expect(listed.requests).toEqual(['GET /operator/workspaces'])
  const closedSince = fakeServer(
    { ...umbrella, isSuspended: true },
    Response.json({ error: 'workspace_being_removed' }, { status: 409 }),
  )
  expect(
    await resumeWorkspace(settings, 'w-umbrella', closedSince.fetcher).catch((error: Error) => error.message),
  ).toBe(message)
})
