import type { Database } from '@spyria/db/postgres'
import { log } from '@spyria/kernel'
import { Hono, type MiddlewareHandler } from 'hono'
import {
  issuedWorkspaceLinkOf,
  listWorkspaceLinks,
  recordIssuedWorkspaceLink,
  workspaceLinkKeyOf,
} from '../auth/workspace-links.ts'
import type { RateLimitName } from '../rate-limits.ts'
import { listInstanceWorkspaces, removeWorkspaceByOperator, workspaceExists } from './instance-workspaces.ts'
import { isSignedByOperator } from './operator-requests.ts'
import { workspaceArchiveOf } from './workspace-archive.ts'

type OperatorRouteSettings = {
  tokenSecret: string
  database: Database
  rateLimited: (name: RateLimitName) => MiddlewareHandler
}

const jsonOf = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export const createOperatorRoutes = ({ tokenSecret, database, rateLimited }: OperatorRouteSettings) => {
  const key = workspaceLinkKeyOf(tokenSecret)
  const sql = database.$client
  return new Hono<{ Variables: { operatorBody: unknown } }>()
    .use(rateLimited('operatorRequests'), async (context, next) => {
      const body = await context.req.text()
      const { pathname, search } = new URL(context.req.url)
      const request = { method: context.req.method, pathAndQuery: `${pathname}${search}`, body }
      if (!isSignedByOperator(key, context.req.header('authorization'), request))
        return context.json({ error: 'not_signed_by_operator' }, 401)
      context.set('operatorBody', jsonOf(body))
      await next()
    })
    .get('/workspaces', async (context) => context.json({ workspaces: await listInstanceWorkspaces(sql) }))
    .get('/workspaces/:workspaceId/archive', async (context) => {
      const workspaceId = context.req.param('workspaceId')
      if (!(await workspaceExists(sql, workspaceId))) return context.json({ error: 'workspace_not_found' }, 404)
      log.info({
        event: 'operator.workspace_exported',
        body: 'The operator exported a workspace',
        attributes: { 'workspace.id': workspaceId },
      })
      return new Response(workspaceArchiveOf(sql, workspaceId), {
        headers: { 'content-type': 'application/gzip', 'cache-control': 'no-store' },
      })
    })
    .post('/workspaces/:workspaceId/remove', async (context) => {
      const workspaceId = context.req.param('workspaceId')
      const { name } = (context.get('operatorBody') ?? {}) as { name?: unknown }
      if (typeof name !== 'string') return context.json({ error: 'name_required' }, 400)
      const removal = await removeWorkspaceByOperator(database, { workspaceId, confirmedName: name })
      if (removal.status === 'not_found') return context.json({ error: 'workspace_not_found' }, 404)
      if (removal.status === 'name_mismatch') return context.json({ error: 'name_mismatch' }, 400)
      log.info({
        event: 'operator.workspace_removed',
        body: 'The operator removed a workspace, which is now purged',
        attributes: { 'workspace.id': workspaceId, 'domain_claims.released': removal.releasedDomains.length },
      })
      return context.json(removal)
    })
    .get('/workspace-links', async (context) => context.json({ links: await listWorkspaceLinks(sql) }))
    .post('/workspace-links', async (context) => {
      const issued = issuedWorkspaceLinkOf(context.get('operatorBody'))
      if (!issued) return context.json({ error: 'workspace_link_not_valid' }, 400)
      if (!(await recordIssuedWorkspaceLink(sql, issued))) return context.json({ error: 'workspace_link_exists' }, 409)
      return context.json({ status: 'recorded' }, 201)
    })
}
