import type { Database } from '@spyria/db/postgres'
import { log } from '@spyria/kernel'
import { type Context, Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  issuedWorkspaceLinkOf,
  listWorkspaceLinks,
  recordIssuedWorkspaceLink,
  workspaceLinkKeyOf,
} from '../auth/workspace-links.ts'
import type { RateLimitName } from '../rate-limits.ts'
import {
  archiveReadinessOf,
  closeWorkspaceByOperator,
  listInstanceWorkspaces,
  purgeClosedWorkspace,
} from './instance-workspaces.ts'
import { createSpentSignatures, operatorSignatureIn } from './operator-requests.ts'
import {
  archiveManifestOf,
  archivePageOf,
  fileChunkBytes,
  fileChunkOf,
  isArchiveKind,
  largestPostgresValueBytes,
} from './workspace-archive.ts'

type OperatorRouteSettings = {
  tokenSecret: string
  database: Database
  rateLimited: (name: RateLimitName) => MiddlewareHandler
}
type OperatorEnvironment = { Variables: { operatorBody: unknown } }

const operatorBodyMaxBytes = 64 * 1024

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const namedWorkspaceOf = (context: Context<OperatorEnvironment>) => {
  const { name } = (context.get('operatorBody') ?? {}) as { name?: unknown }
  return typeof name === 'string'
    ? { workspaceId: context.req.param('workspaceId') ?? '', confirmedName: name }
    : undefined
}

const refusalOf = (context: Context<OperatorEnvironment>, status: string) => {
  if (status === 'not_found') return context.json({ error: 'workspace_not_found' }, 404)
  if (status === 'name_mismatch') return context.json({ error: 'name_mismatch' }, 400)
  if (status === 'not_closed') return context.json({ error: 'workspace_not_closed' }, 409)
  if (status === 'stopping') return context.json({ error: 'workspace_still_stopping' }, 409)
  if (status === 'archive_incomplete') return context.json({ error: 'archive_incomplete' }, 409)
  return context.json({ error: 'workspace_purge_started' }, 409)
}

export const createOperatorRoutes = ({ tokenSecret, database, rateLimited }: OperatorRouteSettings) => {
  const key = workspaceLinkKeyOf(tokenSecret)
  const sql = database.$client
  const spentSignatures = createSpentSignatures()
  return new Hono<OperatorEnvironment>()
    .use(
      rateLimited('operatorRequests'),
      bodyLimit({
        maxSize: operatorBodyMaxBytes,
        onError: (context) => context.json({ error: 'body_too_large' }, 413),
      }),
    )
    .use(async (context, next) => {
      const body = await context.req.text()
      const { pathname, search } = new URL(context.req.url)
      const request = { method: context.req.method, pathAndQuery: `${pathname}${search}`, body }
      const signed = operatorSignatureIn(key, context.req.header('authorization'), request)
      if (!signed || !spentSignatures.spend(signed)) return context.json({ error: 'not_signed_by_operator' }, 401)
      context.set('operatorBody', jsonOf(body))
      await next()
    })
    .get('/workspaces', async (context) => context.json({ workspaces: await listInstanceWorkspaces(sql) }))
    .post('/workspaces/:workspaceId/close', async (context) => {
      const named = namedWorkspaceOf(context)
      if (!named) return context.json({ error: 'name_required' }, 400)
      const closing = await closeWorkspaceByOperator(database, named)
      if (closing.status !== 'closed') return refusalOf(context, closing.status)
      log.info({
        event: 'operator.workspace_closed',
        body: 'The operator closed a workspace to remove it',
        attributes: { 'workspace.id': named.workspaceId },
      })
      return context.json(closing)
    })
    .use('/workspaces/:workspaceId/archive/*', async (context, next) => {
      const readiness = await archiveReadinessOf(sql, context.req.param('workspaceId') ?? '')
      if (readiness !== 'ready') return refusalOf(context, readiness)
      await next()
    })
    .get('/workspaces/:workspaceId/archive/manifest', async (context) => {
      const workspaceId = context.req.param('workspaceId')
      log.info({
        event: 'operator.workspace_exported',
        body: 'The operator started exporting a closed workspace',
        attributes: { 'workspace.id': workspaceId },
      })
      return context.json(await archiveManifestOf(sql, workspaceId))
    })
    .get('/workspaces/:workspaceId/archive/records', async (context) => {
      const kind = context.req.query('kind')
      if (!isArchiveKind(kind)) return context.json({ error: 'archive_kind_not_valid' }, 400)
      const page = { workspaceId: context.req.param('workspaceId'), kind, after: context.req.query('after') ?? '' }
      return context.json(await archivePageOf(sql, page))
    })
    .get('/workspaces/:workspaceId/archive/files/:fileId/chunks/:index', async (context) => {
      const index = Number(context.req.param('index'))
      const isChunkIndex =
        Number.isSafeInteger(index) && index >= 0 && index * fileChunkBytes < largestPostgresValueBytes
      if (!isChunkIndex) return context.json({ error: 'file_chunk_not_found' }, 404)
      const chunk = await fileChunkOf(sql, {
        workspaceId: context.req.param('workspaceId'),
        fileId: context.req.param('fileId'),
        index,
      })
      if (!chunk) return context.json({ error: 'file_chunk_not_found' }, 404)
      return new Response(new Uint8Array(chunk), {
        headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' },
      })
    })
    .post('/workspaces/:workspaceId/purge', async (context) => {
      const named = namedWorkspaceOf(context)
      if (!named) return context.json({ error: 'name_required' }, 400)
      const { counts } = (context.get('operatorBody') ?? {}) as { counts?: unknown }
      const purge = await purgeClosedWorkspace(database, { ...named, archivedCounts: counts })
      if (purge.status !== 'purging') return refusalOf(context, purge.status)
      log.info({
        event: 'operator.workspace_purge_scheduled',
        body: 'The operator released a closed workspace and scheduled its purge',
        attributes: { 'workspace.id': named.workspaceId, 'domain_claims.released': purge.releasedDomains.length },
      })
      return context.json(purge)
    })
    .get('/workspace-links', async (context) => context.json({ links: await listWorkspaceLinks(sql) }))
    .post('/workspace-links', async (context) => {
      const issued = issuedWorkspaceLinkOf(context.get('operatorBody'))
      if (!issued) return context.json({ error: 'workspace_link_not_valid' }, 400)
      if (!(await recordIssuedWorkspaceLink(sql, issued))) return context.json({ error: 'workspace_link_exists' }, 409)
      return context.json({ status: 'recorded' }, 201)
    })
}
