import { createHash, createHmac } from 'node:crypto'
import type { Database } from '@spyria/db/postgres'
import { WorkspaceLinkNotValid } from '@spyria/workspace/server'
import { isSameSecret } from './same-secret.ts'
import type { Sql as TransactionSql } from './sessions.ts'

type Sql = Database['$client'] | TransactionSql
export type WorkspaceLink = { id: string; expiresAt: number }
export type WorkspaceLinkRevocation = 'revoked' | 'already_used' | 'already_revoked'
export type IssuedWorkspaceLink = WorkspaceLink & { note: string | null }
export type WorkspaceLinkStatus = 'pending' | 'used' | 'revoked' | 'expired'
export type WorkspaceLinkListing = {
  id: string
  note: string | null
  status: WorkspaceLinkStatus
  issuedAt: Date | null
  expiresAt: Date
  usedAt: Date | null
  revokedAt: Date | null
}

const linkPattern = /^([\w-]{1,64})\.(\d{1,12})\.([\w-]{1,128})$/
const linkIdPattern = /^[\w-]{1,64}$/
const latestTimestampMilliseconds = Date.UTC(9999, 11, 31, 23, 59, 59)
const isTimestamp = (milliseconds: number) => milliseconds >= 0 && milliseconds <= latestTimestampMilliseconds
export const workspaceLinkNoteMaxLength = 200

export const workspaceLinkKeyOf = (tokenSecret: string) =>
  createHash('sha512').update(`${tokenSecret}:workspace-link`).digest('hex')

const signatureOf = (key: string, id: string, expiresAtSeconds: string) =>
  createHmac('sha384', key).update(`workspace-link.${id}.${expiresAtSeconds}`).digest('base64url')

export const workspaceLinkOf = (key: string, token: unknown, now = Date.now()): WorkspaceLink | undefined => {
  const [, id = '', expiresAtSeconds = '', signature = ''] =
    linkPattern.exec(typeof token === 'string' ? token : '') ?? []
  if (!isSameSecret(signatureOf(key, id, expiresAtSeconds), signature)) return undefined
  const expiresAt = Number(expiresAtSeconds) * 1000
  return expiresAt > now && isTimestamp(expiresAt) ? { id, expiresAt } : undefined
}

export const issuedWorkspaceLinkOf = (body: unknown): IssuedWorkspaceLink | undefined => {
  const { id, expiresAt, note } = (body ?? {}) as Record<string, unknown>
  const trimmedNote = typeof note === 'string' ? note.trim() : ''
  if (typeof id !== 'string' || !linkIdPattern.test(id)) return undefined
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || !isTimestamp(expiresAt)) return undefined
  if (note !== undefined && note !== null && typeof note !== 'string') return undefined
  if (trimmedNote.length > workspaceLinkNoteMaxLength) return undefined
  return { id, expiresAt, note: trimmedNote || null }
}

const timestampOf = (milliseconds: number) => new Date(milliseconds).toISOString()

export const recordIssuedWorkspaceLink = async (sql: Sql, { id, expiresAt, note }: IssuedWorkspaceLink) =>
  (
    await sql`
      insert into workspace_links (id, expires_at, issued_at, note)
      values (${id}, ${timestampOf(expiresAt)}::timestamptz, now(), ${note})
      on conflict (id) do nothing returning id`
  ).length > 0

export const isWorkspaceLinkUnspent = async (sql: Sql, { id }: WorkspaceLink) =>
  (await sql`select 1 from workspace_links where id = ${id} and (used_at is not null or revoked_at is not null)`)
    .length === 0

export const spendWorkspaceLink = async (sql: Sql, { id, expiresAt }: WorkspaceLink) => {
  if (expiresAt <= Date.now()) throw new WorkspaceLinkNotValid()
  const spent = await sql`
    insert into workspace_links (id, expires_at, used_at) values (${id}, ${timestampOf(expiresAt)}::timestamptz, now())
    on conflict (id) do update set used_at = now()
      where workspace_links.used_at is null and workspace_links.revoked_at is null
    returning id`
  if (spent.length === 0) throw new WorkspaceLinkNotValid()
}

export const revokeWorkspaceLink = async (
  sql: Sql,
  { id, expiresAt }: WorkspaceLink,
): Promise<WorkspaceLinkRevocation> => {
  const revoked = await sql`
    insert into workspace_links (id, expires_at, revoked_at) values (${id}, ${timestampOf(expiresAt)}::timestamptz, now())
    on conflict (id) do update set revoked_at = now()
      where workspace_links.used_at is null and workspace_links.revoked_at is null
    returning id`
  if (revoked.length > 0) return 'revoked'
  const [existing] = await sql<
    { usedAt: Date | null }[]
  >`select used_at as "usedAt" from workspace_links where id = ${id}`
  return existing?.usedAt ? 'already_used' : 'already_revoked'
}

export const listWorkspaceLinks = (sql: Sql) =>
  sql<WorkspaceLinkListing[]>`
    select id, note,
      case when used_at is not null then 'used' when revoked_at is not null then 'revoked'
        when expires_at <= now() then 'expired' else 'pending' end as status,
      issued_at as "issuedAt", expires_at as "expiresAt", used_at as "usedAt", revoked_at as "revokedAt"
    from workspace_links order by coalesce(issued_at, used_at, revoked_at) desc, id`
