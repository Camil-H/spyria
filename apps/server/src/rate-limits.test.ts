import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type LogEvent, setLogOutput } from '@spyria/kernel'
import {
  addressGroupOf,
  clientAddressOf,
  createFreeWorkspaceLimit,
  createRateLimiter,
  limitOfMutation,
  RateLimited,
  rateBudgets,
  trustedProxyOf,
} from './rate-limits.ts'

beforeEach(() => setLogOutput(() => {}))
afterEach(() => setLogOutput(undefined))

const clock = () => {
  let at = 1_000_000
  return { now: () => at, advance: (milliseconds: number) => (at += milliseconds) }
}
const refusalOf = (take: () => void) => {
  try {
    take()
  } catch (error) {
    if (error instanceof RateLimited) return error
    throw error
  }
}

test('a budget lets its count through, then refuses with the seconds until one more is refilled', () => {
  const time = clock()
  const limit = createRateLimiter(rateBudgets, time.now)
  for (let request = 0; request < 10; request++) limit('emailRouting', { address: '203.0.113.7' })
  expect(refusalOf(() => limit('emailRouting', { address: '203.0.113.7' }))).toMatchObject({
    code: 'rate_limited',
    retryAfterSeconds: 6,
    message: 'Too many requests: try again in 6 seconds.',
  })
  time.advance(6_000)
  expect(refusalOf(() => limit('emailRouting', { address: '203.0.113.7' }))).toBeUndefined()
  expect(refusalOf(() => limit('emailRouting', { address: '203.0.113.7' }))).toBeInstanceOf(RateLimited)
  time.advance(60_000)
  for (let request = 0; request < 10; request++) limit('emailRouting', { address: '203.0.113.7' })
})

test('addresses, workspaces, members and limit names have separate buckets', () => {
  const limit = createRateLimiter(rateBudgets, clock().now)
  for (let request = 0; request < 50; request++) limit('invites', { workspaceId: 'acme', userId: 'alice' })
  expect(refusalOf(() => limit('invites', { workspaceId: 'acme', userId: 'bob' }))).toBeInstanceOf(RateLimited)
  expect(refusalOf(() => limit('invites', { workspaceId: 'globex', userId: 'alice' }))).toBeUndefined()
  for (let request = 0; request < 10; request++) limit('runtimeCreation', { workspaceId: 'acme', userId: 'alice' })
  expect(refusalOf(() => limit('runtimeCreation', { workspaceId: 'acme', userId: 'bob' }))).toBeUndefined()
  expect(refusalOf(() => limit('runtimeCreation', { workspaceId: 'globex', userId: 'alice' }))).toBeUndefined()
  expect(refusalOf(() => limit('prompts', { workspaceId: 'acme', userId: 'alice' }))).toBeUndefined()
  for (let request = 0; request < 10; request++) limit('emailRouting', { address: '203.0.113.7' })
  expect(refusalOf(() => limit('emailRouting', { address: '198.51.100.2' }))).toBeUndefined()
})

test('the members of a workspace share one budget for prompts, messages, uploads and runtimes, refused in its own words, while other workspaces and reads keep theirs', () => {
  const time = clock()
  const limit = createRateLimiter(
    { ...rateBudgets, workspaceRequests: { ...rateBudgets.workspaceRequests, count: 4 } },
    time.now,
  )
  limit('prompts', { workspaceId: 'acme', userId: 'alice' })
  limit('messages', { workspaceId: 'acme', userId: 'bob' })
  limit('uploads', { workspaceId: 'acme', userId: 'carol' })
  limit('runtimeCreation', { workspaceId: 'acme', userId: 'dave' })
  expect(refusalOf(() => limit('messages', { workspaceId: 'acme', userId: 'erin' }))).toMatchObject({
    code: 'workspace_rate_limited',
    retryAfterSeconds: 15,
    message: 'Your workspace is sending too many requests: try again in 15 seconds.',
  })
  expect(refusalOf(() => limit('attachmentReads', { workspaceId: 'acme', userId: 'erin' }))).toBeUndefined()
  expect(refusalOf(() => limit('invites', { workspaceId: 'acme', userId: 'erin' }))).toBeUndefined()
  expect(refusalOf(() => limit('messages', { workspaceId: 'globex', userId: 'erin' }))).toBeUndefined()
  time.advance(15_000)
  expect(refusalOf(() => limit('messages', { workspaceId: 'acme', userId: 'erin' }))).toBeUndefined()
})

test('a member refused by their own budget spends none of the workspace’s', () => {
  const limit = createRateLimiter(
    {
      ...rateBudgets,
      prompts: { ...rateBudgets.prompts, count: 1 },
      workspaceRequests: { ...rateBudgets.workspaceRequests, count: 2 },
    },
    clock().now,
  )
  limit('prompts', { workspaceId: 'acme', userId: 'alice' })
  for (let request = 0; request < 5; request++)
    expect(refusalOf(() => limit('prompts', { workspaceId: 'acme', userId: 'alice' }))?.code).toBe('rate_limited')
  expect(refusalOf(() => limit('prompts', { workspaceId: 'acme', userId: 'bob' }))).toBeUndefined()
})

test('a hit logs one rate_limit.hit line with the limit name and ids, never the address', () => {
  const events: LogEvent[] = []
  setLogOutput((_, logEvent) => events.push(logEvent))
  const limit = createRateLimiter({ ...rateBudgets, prompts: { ...rateBudgets.prompts, count: 1 } }, clock().now)
  limit('prompts', { address: '203.0.113.7', workspaceId: 'acme', userId: 'alice' })
  refusalOf(() => limit('prompts', { address: '203.0.113.7', workspaceId: 'acme', userId: 'alice' }))
  limit('signInCallback', { address: '203.0.113.7' })
  expect(events).toEqual([
    {
      event: 'rate_limit.hit',
      body: 'A rate limit was hit',
      attributes: { 'rate_limit.name': 'prompts', 'workspace.id': 'acme', 'user.id': 'alice' },
    },
  ])
})

test('CF-Connecting-IP is the client address only behind Cloudflare, else the socket address', () => {
  const request = new Request('http://spyria.test/auth/login', { headers: { 'cf-connecting-ip': '203.0.113.7' } })
  expect(clientAddressOf(request, '10.0.0.5', 'cloudflare')).toBe('203.0.113.7')
  expect(clientAddressOf(request, '10.0.0.5', undefined)).toBe('10.0.0.5')
  expect(clientAddressOf(new Request('http://spyria.test/'), '10.0.0.5', 'cloudflare')).toBe('10.0.0.5')
})

test('behind a cloud load balancer, the client is the address that many hops from the end of X-Forwarded-For, which a client cannot forge', () => {
  const forwarded = (value: string) => new Request('http://spyria.test/', { headers: { 'x-forwarded-for': value } })
  expect(clientAddressOf(forwarded('6.6.6.6, 203.0.113.7'), '10.0.0.5', { forwardedHops: 1 })).toBe('203.0.113.7')
  expect(clientAddressOf(forwarded('6.6.6.6, 203.0.113.7, 35.191.0.1'), '10.0.0.5', { forwardedHops: 2 })).toBe(
    '203.0.113.7',
  )
  expect(clientAddressOf(forwarded(''), '10.0.0.5', { forwardedHops: 1 })).toBe('10.0.0.5')
  expect(clientAddressOf(forwarded('203.0.113.7'), '10.0.0.5', { forwardedHops: 2 })).toBe('10.0.0.5')
  expect(trustedProxyOf('x-forwarded-for:2')).toEqual({ forwardedHops: 2 })
  expect(trustedProxyOf('cloudflare')).toBe('cloudflare')
  expect(trustedProxyOf('nginx')).toBeUndefined()
})

test('invites, agent retries and runtime or fork creation are limited by name; a message is limited by its chat inside the mutation', () => {
  expect(limitOfMutation('workspace.inviteMember', {})).toBe('invites')
  expect(limitOfMutation('conversation.retryAgent', {})).toBe('prompts')
  expect(limitOfMutation('conversation.sendMessage', {})).toBeUndefined()
  expect(limitOfMutation('conversation.forkChat', {})).toBe('runtimeCreation')
  expect(limitOfMutation('workspace.createChat', { type: 'runtime' })).toBe('runtimeCreation')
  expect(limitOfMutation('workspace.createChat', { type: 'channel' })).toBeUndefined()
  expect(limitOfMutation('conversation.markChatRead', {})).toBeUndefined()
})

test('a spray of addresses keeps at most 10,000 buckets of that limit, sweeps at most every 10 seconds, and a member call stays cheap', () => {
  const time = clock()
  const limit = createRateLimiter(rateBudgets, time.now)
  for (let request = 0; request < 50_000; request++) {
    limit('workspaceCreation', { address: `2001:db8::${request.toString(16)}` })
    time.advance(1)
  }
  expect(limit.bucketCount('workspaceCreation')).toBe(10_000)
  const durations: number[] = []
  for (let request = 0; request < 1_000; request++) {
    const startedAt = Bun.nanoseconds()
    limit('messages', { workspaceId: `workspace-${request % 5}`, userId: `member-${request % 50}` })
    durations.push(Bun.nanoseconds() - startedAt)
    time.advance(1)
  }
  const medianMicroseconds = (durations.toSorted((first, second) => first - second)[500] ?? 0) / 1000
  expect(medianMicroseconds).toBeLessThan(20)
  expect(limit.bucketCount('workspaceCreation')).toBe(10_000)
  expect(limit.bucketCount('messages')).toBe(50)
})

test('the least recently used bucket of a limit is evicted first, so an email in use keeps its budget during a spray of others', () => {
  const time = clock()
  const limit = createRateLimiter(
    { ...rateBudgets, emailCodeChecksPerEmail: { ...rateBudgets.emailCodeChecksPerEmail, count: 2 } },
    time.now,
  )
  limit('emailCodeChecksPerEmail', { address: 'victim@example.com' })
  for (let request = 0; request < 18_000; request++) {
    limit('emailCodeChecksPerEmail', { address: `sprayed-${request}@example.com` })
    if (request === 9_000) limit('emailCodeChecksPerEmail', { address: 'victim@example.com' })
  }
  expect(limit.bucketCount('emailCodeChecksPerEmail')).toBe(10_000)
  expect(refusalOf(() => limit('emailCodeChecksPerEmail', { address: 'victim@example.com' }))).toBeInstanceOf(
    RateLimited,
  )
})

test('a spray on one limit never evicts the buckets of another, so the per-email budgets survive a spray of addresses', () => {
  const time = clock()
  const limit = createRateLimiter(
    { ...rateBudgets, emailCodeChecksPerEmail: { ...rateBudgets.emailCodeChecksPerEmail, count: 1 } },
    time.now,
  )
  limit('emailCodeChecksPerEmail', { address: 'victim@example.com' })
  for (let request = 0; request < 30_000; request++)
    limit('workspaceCreation', { address: `198.51.${request >> 8}.${request & 255}` })
  expect(limit.bucketCount('emailCodeChecksPerEmail')).toBe(1)
  expect(refusalOf(() => limit('emailCodeChecksPerEmail', { address: 'victim@example.com' }))).toBeInstanceOf(
    RateLimited,
  )
})

test('an IPv6 client is limited by its /64 network, as one address, and an IPv4 one by its address', () => {
  expect(addressGroupOf('2001:db8:85a3:12:1:2:3:4')).toBe('2001:db8:85a3:12::/64')
  expect(addressGroupOf('2001:DB8:85A3:0012:ffff::1')).toBe('2001:db8:85a3:12::/64')
  expect(addressGroupOf('2001:db8::1')).toBe('2001:db8:0:0::/64')
  expect(addressGroupOf('[2001:db8::1]')).toBe('2001:db8:0:0::/64')
  expect(addressGroupOf('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
  expect(addressGroupOf('::1')).toBe('0:0:0:0::/64')
  expect(addressGroupOf('::ffff:203.0.113.7')).toBe('203.0.113.7')
  expect(addressGroupOf('203.0.113.7')).toBe('203.0.113.7')
  expect(addressGroupOf('')).toBe('')
  expect(addressGroupOf('not:an::address::')).toBe('not:an::address::')
  const limit = createRateLimiter({ ...rateBudgets, workspaceCreation: { ...rateBudgets.workspaceCreation, count: 1 } })
  limit('workspaceCreation', { address: addressGroupOf('2001:db8:1:2::a') })
  expect(
    refusalOf(() => limit('workspaceCreation', { address: addressGroupOf('2001:db8:1:2:ffff:ffff:ffff:ffff') })),
  ).toBeInstanceOf(RateLimited)
  expect(refusalOf(() => limit('workspaceCreation', { address: addressGroupOf('2001:db8:1:3::a') }))).toBeUndefined()
})

test('free workspaces are limited to 3 a day from one address and 500 a day on the instance, each refused with its own plain reason, and the instance cap is logged once each time it is reached', () => {
  const time = clock()
  const events: LogEvent[] = []
  setLogOutput((_, logEvent) => events.push(logEvent))
  const limitFreeWorkspace = createFreeWorkspaceLimit(createRateLimiter(rateBudgets, time.now), rateBudgets)
  for (let created = 0; created < 3; created++) limitFreeWorkspace('203.0.113.7')
  expect(refusalOf(() => limitFreeWorkspace('203.0.113.7'))).toMatchObject({
    code: 'free_workspaces_from_address_limited',
    message: 'Too many free workspaces were created from your network today: try again later.',
  })
  for (let created = 3; created < 500; created++) limitFreeWorkspace(`198.51.100.${created}`)
  for (const attempt of [1, 2])
    expect(refusalOf(() => limitFreeWorkspace(`192.0.2.${attempt}`))).toMatchObject({
      code: 'free_workspaces_paused',
      message: 'This Spyria is not creating more free workspaces today: try again later.',
    })
  const capReached = () => events.filter(({ event }) => event === 'workspace.free_workspaces_cap_reached')
  expect(capReached()).toEqual([
    {
      event: 'workspace.free_workspaces_cap_reached',
      body: 'This instance created as many free workspaces as it allows in a day: it refuses more until the cap refills',
      attributes: { 'rate_limit.count': 500 },
    },
  ])
  time.advance(24 * 60 * 60_000)
  limitFreeWorkspace('192.0.2.1')
  for (let created = 1; created < 500; created++) limitFreeWorkspace(`198.51.100.${created}`)
  expect(refusalOf(() => limitFreeWorkspace('192.0.2.2'))).toMatchObject({ code: 'free_workspaces_paused' })
  expect(capReached()).toHaveLength(2)
})
