import { expect, test } from 'bun:test'
import { parseFlags } from './flags.ts'
import { workspaceLinkKeyOf } from './workspace-link.ts'
import { setWorkspacePlan, workspacePlanRequestOf } from './workspace-plan.ts'
import type { InstanceWorkspace } from './workspaces.ts'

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
  plan: 'grandfathered',
}

const fakeServer = (workspace: InstanceWorkspace, answer: Response) => {
  const requests: string[] = []
  const fetcher = async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url)
    requests.push(`${init.method} ${pathname}${init.body ? ` ${init.body}` : ''}`)
    if (pathname === '/operator/workspaces') return Response.json({ workspaces: [workspace] })
    return answer
  }
  return { requests, fetcher }
}

test('workspace-plan takes one workspace and a plan, with the included runtime hours of each size for enterprise', () => {
  expect(workspacePlanRequestOf(parseFlags(['workspace-plan', 'w-umbrella', 'team', '--cloud', 'aws']))).toEqual({
    workspaceId: 'w-umbrella',
    plan: 'team',
    includedRuntimeHours: null,
  })
  expect(
    workspacePlanRequestOf(
      parseFlags(['workspace-plan', 'w-umbrella', 'enterprise', '--runtime-hours', '400, 100,20']),
    ),
  ).toEqual({
    workspaceId: 'w-umbrella',
    plan: 'enterprise',
    includedRuntimeHours: { small: 400, medium: 100, large: 20 },
  })
  const usage =
    'spyria workspace-plan takes the id of one workspace, as spyria workspaces lists it, and starter, team or enterprise'
  for (const given of [
    ['workspace-plan'],
    ['workspace-plan', 'w-umbrella'],
    ['workspace-plan', 'w-umbrella', 'free'],
    ['workspace-plan', 'w-umbrella', 'team', 'enterprise'],
  ])
    expect(() => workspacePlanRequestOf(parseFlags(given))).toThrow(usage)
})

test('runtime hours are three whole numbers, for enterprise only', () => {
  const hoursUsage =
    '--runtime-hours takes the hours included each month for small, medium and large hosts, as whole numbers: for example --runtime-hours 400,100,20'
  for (const hours of [['--runtime-hours'], ['--runtime-hours', '400,100'], ['--runtime-hours', '400,1.5,20']])
    expect(() => workspacePlanRequestOf(parseFlags(['workspace-plan', 'w-umbrella', 'enterprise', ...hours]))).toThrow(
      hoursUsage,
    )
  expect(() =>
    workspacePlanRequestOf(parseFlags(['workspace-plan', 'w-umbrella', 'team', '--runtime-hours', '1,1,1'])),
  ).toThrow('--runtime-hours is for enterprise only: Team includes the hours of each size this Spyria sets')
})

test('setting a plan sends the workspace name with the plan, and says why the server refused it', async () => {
  const { requests, fetcher } = fakeServer(umbrella, Response.json({ status: 'set' }))
  const request = { workspaceId: 'w-umbrella', plan: 'enterprise' as const, includedRuntimeHours: null }
  expect(await setWorkspacePlan(settings, request, fetcher)).toEqual({ name: 'Umbrella' })
  expect(requests).toEqual([
    'GET /operator/workspaces',
    'POST /operator/workspaces/w-umbrella/plan {"name":"Umbrella","plan":{"plan":"enterprise","includedRuntimeHours":null}}',
  ])
  const refused = fakeServer(
    umbrella,
    Response.json(
      { error: 'plan_not_valid', message: 'The plan is one of starter, team, enterprise' },
      { status: 400 },
    ),
  )
  expect(await setWorkspacePlan(settings, request, refused.fetcher).catch((error: Error) => error.message)).toBe(
    'The plan is one of starter, team, enterprise',
  )
})

test('the plan of a workspace being removed cannot change', async () => {
  const request = { workspaceId: 'w-umbrella', plan: 'starter' as const, includedRuntimeHours: null }
  const listed = fakeServer({ ...umbrella, isBeingRemoved: true }, Response.json({ status: 'set' }))
  expect(await setWorkspacePlan(settings, request, listed.fetcher).catch((error: Error) => error.message)).toBe(
    'Umbrella is being removed, so its plan cannot change',
  )
  expect(listed.requests).toEqual(['GET /operator/workspaces'])
  const removedMeanwhile = fakeServer(umbrella, Response.json({ error: 'workspace_being_removed' }, { status: 409 }))
  expect(
    await setWorkspacePlan(settings, request, removedMeanwhile.fetcher).catch((error: Error) => error.message),
  ).toBe('Umbrella is being removed, so its plan cannot change')
})

test('a plan refused because the workspace still pays through a live subscription says so, rather than that it is being removed', async () => {
  const request = { workspaceId: 'w-umbrella', plan: 'enterprise' as const, includedRuntimeHours: null }
  const message = 'This workspace pays for Team through a live subscription: cancel it in Stripe first'
  const refused = fakeServer(umbrella, Response.json({ error: 'subscription_still_live', message }, { status: 409 }))
  expect(await setWorkspacePlan(settings, request, refused.fetcher).catch((error: Error) => error.message)).toBe(
    message,
  )
})
