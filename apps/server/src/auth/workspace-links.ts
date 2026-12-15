import { createHash, createHmac } from 'node:crypto'
import type { Database } from '@spyria/db/postgres'
import { WorkspaceLinkNotValid } from '@spyria/workspace/server'
import { isSameSecret } from './same-secret.ts'
import type { Sql as TransactionSql } from './sessions.ts'

type Sql = Database['$client'] | TransactionSql
export type WorkspaceLink = { id: string; expiresAt: number }
export type WorkspaceLinkRevocation = 'revoked' | 'already_used' | 'already_revoked'

const linkPattern = /^([\w-]{1,64})\.(\d{1,12})\.([\w-]{1,128})$/

export const workspaceLinkKeyOf = (tokenSecret: string) =>
  createHash('sha512').update(`${tokenSecret}:workspace-link`).digest('hex')

const signatureOf = (key: string, id: string, expiresAtSeconds: string) =>
  createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')

export const workspaceLinkOf = (key: string, token: unknown, now = Date.now()): WorkspaceLink | undefined => {
  const [, id = '', expiresAtSeconds = '', signature = ''] =
    linkPattern.exec(typeof token === 'string' ? token : '') ?? []
  if (!isSameSecret(signatureOf(key, id, expiresAtSeconds), signature)) return undefined
  const expiresAt = Number(expiresAtSeconds) * 1000
  return expiresAt > now ? { id, expiresAt } : undefined
}

export const isWorkspaceLinkUnspent = async (sql: Sql, { id }: WorkspaceLink) =>
  (await sql`select 1 from workspace_links where id = ${id}`).length === 0

export const spendWorkspaceLink = async (sql: Sql, { id, expiresAt }: WorkspaceLink) => {
  if (expiresAt <= Date.now()) throw new WorkspaceLinkNotValid()
  const spent = await sql`
    insert into workspace_links (id, expires_at, used_at) values (${id}, ${new Date(expiresAt).toISOString()}::timestamptz, now())
    on conflict (id) do nothing returning id`
  if (spent.length === 0) throw new WorkspaceLinkNotValid()
}

export const revokeWorkspaceLink = async (
  sql: Sql,
  { id, expiresAt }: WorkspaceLink,
): Promise<WorkspaceLinkRevocation> => {
  const revoked = await sql`
    insert into workspace_links (id, expires_at, revoked_at) values (${id}, ${new Date(expiresAt).toISOString()}::timestamptz, now())
    on conflict (id) do nothing returning id`
  if (revoked.length > 0) return 'revoked'
  const [existing] = await sql<
    { usedAt: Date | null }[]
  >`select used_at as "usedAt" from workspace_links where id = ${id}`
  return existing?.usedAt ? 'already_used' : 'already_revoked'
}
