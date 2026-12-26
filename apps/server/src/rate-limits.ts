import { DomainError, log } from '@spyria/kernel'
import type { Context, MiddlewareHandler } from 'hono'

type Budget = { count: number; perMilliseconds: number; per: 'address' | 'workspace' | 'member' | 'instance' }
type Requester = { address?: string; workspaceId?: string; userId?: string; databaseName?: string | undefined }
type RequestIp = { requestIP?: (request: Request) => { address: string } | null }
export type TrustedProxy = 'cloudflare' | { forwardedHops: number } | undefined
const forwardedForPattern = /^x-forwarded-for:([1-3])$/

export const isTrustedProxySetting = (setting: string | undefined) =>
  setting === undefined || setting === '' || setting === 'cloudflare' || forwardedForPattern.test(setting)

export const trustedProxyOf = (setting: string | undefined): TrustedProxy => {
  if (setting === 'cloudflare') return 'cloudflare'
  const hops = setting?.match(forwardedForPattern)?.[1]
  return hops ? { forwardedHops: Number(hops) } : undefined
}

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const maximumBuckets = 10_000
const sweepIntervalMilliseconds = 10_000

export const rateBudgets = {
  emailRouting: { count: 10, perMilliseconds: minute, per: 'address' },
  signInCallback: { count: 30, perMilliseconds: minute, per: 'address' },
  emailCodeRequests: { count: 20, perMilliseconds: hour, per: 'address' },
  emailCodeRequestsPerEmail: { count: 5, perMilliseconds: hour, per: 'address' },
  emailCodeChecks: { count: 30, perMilliseconds: hour, per: 'address' },
  emailCodeChecksPerEmail: { count: 20, perMilliseconds: hour, per: 'address' },
  workspaceCreation: { count: 5, perMilliseconds: hour, per: 'address' },
  freeWorkspaces: { count: 3, perMilliseconds: day, per: 'address' },
  freeWorkspacesOnInstance: { count: 500, perMilliseconds: day, per: 'instance' },
  operatorRequests: { count: 600, perMilliseconds: minute, per: 'address' },
  ssoChanges: { count: 10, perMilliseconds: hour, per: 'address' },
  domainClaims: { count: 30, perMilliseconds: hour, per: 'address' },
  setupToken: { count: 10, perMilliseconds: hour, per: 'address' },
  hostConnection: { count: 10, perMilliseconds: minute, per: 'address' },
  zeroConnections: { count: 120, perMilliseconds: minute, per: 'address' },
  githubWebhooks: { count: 600, perMilliseconds: minute, per: 'address' },
  billingWebhooks: { count: 600, perMilliseconds: minute, per: 'address' },
  invites: { count: 50, perMilliseconds: hour, per: 'workspace' },
  prompts: { count: 30, perMilliseconds: minute, per: 'member' },
  messages: { count: 120, perMilliseconds: minute, per: 'member' },
  uploads: { count: 30, perMilliseconds: minute, per: 'member' },
  attachmentReads: { count: 240, perMilliseconds: minute, per: 'member' },
  runtimeMediaReads: { count: 30, perMilliseconds: minute, per: 'member' },
  browserDownloads: { count: 60, perMilliseconds: minute, per: 'address' },
  workspaceDownloads: { count: 30, perMilliseconds: minute, per: 'address' },
  runtimeCreation: { count: 10, perMilliseconds: minute, per: 'member' },
  workspaceRequests: { count: 600, perMilliseconds: minute, per: 'workspace' },
} as const satisfies Record<string, Budget>
export type RateLimitName = keyof typeof rateBudgets
export type RateBudgets = Record<RateLimitName, Budget>

const limitByMutation: Record<string, RateLimitName> = {
  'workspace.inviteMember': 'invites',
  'conversation.retryAgent': 'prompts',
  'conversation.restartSession': 'runtimeCreation',
  'conversation.startRuntimeFromMessage': 'runtimeCreation',
  'conversation.forkChat': 'runtimeCreation',
}

export const limitOfMutation = (name: string, args: unknown): RateLimitName | undefined =>
  limitByMutation[name] ??
  (name === 'workspace.createChat' && (args as { type?: string } | undefined)?.type === 'runtime'
    ? 'runtimeCreation'
    : undefined)

export class RateLimited extends DomainError {
  constructor(
    readonly retryAfterSeconds: number,
    code = 'rate_limited',
    message = `Too many requests: try again in ${retryAfterSeconds} seconds.`,
  ) {
    super(code, message)
  }
}

class FreeWorkspacesFromAddressLimited extends RateLimited {
  constructor(retryAfterSeconds: number) {
    super(
      retryAfterSeconds,
      'free_workspaces_from_address_limited',
      'Too many free workspaces were created from your network today: try again later.',
    )
  }
}

class FreeWorkspacesPaused extends RateLimited {
  constructor(retryAfterSeconds: number) {
    super(
      retryAfterSeconds,
      'free_workspaces_paused',
      'This Spyria is not creating more free workspaces today: try again later.',
    )
  }
}

class WorkspaceRateLimited extends RateLimited {
  constructor(retryAfterSeconds: number) {
    super(
      retryAfterSeconds,
      'workspace_rate_limited',
      `Your workspace is sending too many requests: try again in ${retryAfterSeconds} seconds.`,
    )
  }
}

type Bucket = { tokens: number; refilledAt: number; perMilliseconds: number }

const limitsSharingTheWorkspaceBudget = new Set<RateLimitName>(['prompts', 'messages', 'uploads', 'runtimeCreation'])

const bucketKeyOf = (
  name: RateLimitName,
  per: Budget['per'],
  { address = '', workspaceId = '', userId = '' }: Requester,
) => {
  if (per === 'instance') return name
  return `${name} ${per === 'address' ? address : per === 'workspace' ? workspaceId : `${workspaceId} ${userId}`}`
}

const secondsUntilRefilled = (bucket: Bucket, { count, perMilliseconds }: Budget) =>
  Math.ceil(((1 - bucket.tokens) * perMilliseconds) / count / 1000)

const logHit = (name: RateLimitName, per: Budget['per'], { workspaceId = '', userId = '' }: Requester) =>
  log.warn({
    event: 'rate_limit.hit',
    body: 'A rate limit was hit',
    attributes: {
      'rate_limit.name': name,
      ...((per === 'workspace' || per === 'member') && { 'workspace.id': workspaceId }),
      ...(per === 'member' && { 'user.id': userId }),
    },
  })

type BucketsOfLimit = { buckets: Map<string, Bucket>; sweptAt: number }

export const createRateLimiter = (budgets: RateBudgets, now = Date.now) => {
  const bucketsByLimit = new Map<RateLimitName, BucketsOfLimit>()
  const bucketsOfLimit = (name: RateLimitName) => {
    const limitBuckets = bucketsByLimit.get(name) ?? { buckets: new Map(), sweptAt: Number.NEGATIVE_INFINITY }
    bucketsByLimit.set(name, limitBuckets)
    return limitBuckets
  }
  const forgetRefilled = (limitBuckets: BucketsOfLimit, at: number) => {
    limitBuckets.sweptAt = at
    for (const [bucketKey, bucket] of limitBuckets.buckets)
      if (at - bucket.refilledAt >= bucket.perMilliseconds) limitBuckets.buckets.delete(bucketKey)
  }
  const refilledBucket = (name: RateLimitName, requester: Requester, at: number) => {
    const { count, perMilliseconds, per } = budgets[name]
    const limitBuckets = bucketsOfLimit(name)
    const { buckets } = limitBuckets
    if (buckets.size >= maximumBuckets && at - limitBuckets.sweptAt >= sweepIntervalMilliseconds)
      forgetRefilled(limitBuckets, at)
    const bucketKey = bucketKeyOf(name, per, requester)
    const bucket = buckets.get(bucketKey) ?? { tokens: count, refilledAt: at, perMilliseconds }
    bucket.tokens = Math.min(count, bucket.tokens + ((at - bucket.refilledAt) * count) / perMilliseconds)
    bucket.refilledAt = at
    buckets.delete(bucketKey)
    if (buckets.size >= maximumBuckets) buckets.delete(buckets.keys().next().value ?? '')
    buckets.set(bucketKey, bucket)
    return bucket
  }
  const limit = (name: RateLimitName, requester: Requester) => {
    const at = now()
    const bucket = refilledBucket(name, requester, at)
    if (bucket.tokens < 1) {
      logHit(name, budgets[name].per, requester)
      throw new RateLimited(secondsUntilRefilled(bucket, budgets[name]))
    }
    const workspaceBucket = limitsSharingTheWorkspaceBudget.has(name)
      ? refilledBucket('workspaceRequests', requester, at)
      : undefined
    if (workspaceBucket && workspaceBucket.tokens < 1) {
      logHit('workspaceRequests', 'workspace', requester)
      throw new WorkspaceRateLimited(secondsUntilRefilled(workspaceBucket, budgets.workspaceRequests))
    }
    bucket.tokens -= 1
    if (workspaceBucket) workspaceBucket.tokens -= 1
  }
  return Object.assign(limit, { bucketCount: (name: RateLimitName) => bucketsByLimit.get(name)?.buckets.size ?? 0 })
}
export type RateLimiter = (name: RateLimitName, requester: Requester) => void

const forwardedAddressOf = (request: Request, hops: number) => {
  const addresses = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean)
  return addresses[addresses.length - hops]
}

export const clientAddressOf = (request: Request, socketAddress: string | undefined, trustedProxy: TrustedProxy) =>
  (trustedProxy === 'cloudflare' && request.headers.get('cf-connecting-ip')) ||
  (typeof trustedProxy === 'object' && forwardedAddressOf(request, trustedProxy.forwardedHops)) ||
  socketAddress ||
  ''

const ipv4MappedPattern = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i
const hextetPattern = /^[0-9a-f]{1,4}$/i
const ipv6NetworkHextets = 4

const hextetsOf = (part: string) => (part === '' ? [] : part.split(':'))

const ipv6NetworkOf = (address: string) => {
  const [head = '', tail, ...rest] = address.toLowerCase().split('::')
  if (rest.length > 0) return undefined
  const headHextets = hextetsOf(head)
  const tailHextets = hextetsOf(tail ?? '')
  const missing = 8 - headHextets.length - tailHextets.length
  if (tail === undefined ? missing !== 0 : missing < 1) return undefined
  const hextets = [...headHextets, ...Array<string>(missing).fill('0'), ...tailHextets].slice(0, ipv6NetworkHextets)
  if (!hextets.every((hextet) => hextetPattern.test(hextet))) return undefined
  return `${hextets.map((hextet) => Number.parseInt(hextet, 16).toString(16)).join(':')}::/64`
}

export const addressGroupOf = (address: string) => {
  const unbracketed = address.replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '')
  if (!unbracketed.includes(':')) return address
  return unbracketed.match(ipv4MappedPattern)?.[1] ?? ipv6NetworkOf(unbracketed) ?? address
}

export const requestAddressOf = (context: Context, trustedProxy: TrustedProxy) =>
  addressGroupOf(
    clientAddressOf(
      context.req.raw,
      (context.env as RequestIp | undefined)?.requestIP?.(context.req.raw)?.address,
      trustedProxy,
    ),
  )

const rethrownAs = (error: unknown, Refusal: new (retryAfterSeconds: number) => RateLimited) =>
  error instanceof RateLimited ? new Refusal(error.retryAfterSeconds) : error

export const createFreeWorkspaceLimit = (limit: RateLimiter, budgets: RateBudgets) => {
  let isInstanceCapReached = false
  return (address: string) => {
    try {
      limit('freeWorkspaces', { address })
    } catch (error) {
      throw rethrownAs(error, FreeWorkspacesFromAddressLimited)
    }
    try {
      limit('freeWorkspacesOnInstance', {})
      isInstanceCapReached = false
    } catch (error) {
      if (error instanceof RateLimited && !isInstanceCapReached)
        log.warn({
          event: 'workspace.free_workspaces_cap_reached',
          body: 'This instance created as many free workspaces as it allows in a day: it refuses more until the cap refills',
          attributes: { 'rate_limit.count': budgets.freeWorkspacesOnInstance.count },
        })
      isInstanceCapReached ||= error instanceof RateLimited
      throw rethrownAs(error, FreeWorkspacesPaused)
    }
  }
}
export type FreeWorkspaceLimit = ReturnType<typeof createFreeWorkspaceLimit>

export const rateLimitedBy =
  (limit: RateLimiter, trustedProxy: TrustedProxy) =>
  (name: RateLimitName, requesterAddressOf?: (context: Context) => Promise<string>): MiddlewareHandler =>
  async (context: Context, next) => {
    const address = requesterAddressOf ? await requesterAddressOf(context) : requestAddressOf(context, trustedProxy)
    try {
      limit(name, {
        address,
        ...(context.get('zeroContext') as Requester | undefined),
      })
    } catch (error) {
      if (!(error instanceof RateLimited)) throw error
      const headers = { 'retry-after': String(error.retryAfterSeconds) }
      return context.req.path.startsWith('/api/')
        ? context.json({ error: error.code, message: error.message }, 429, headers)
        : context.text(error.message, 429, headers)
    }
    await next()
  }
