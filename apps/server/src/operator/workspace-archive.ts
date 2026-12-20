import type { Database } from '@spyria/db/postgres'
import type { Sql as TransactionSql } from '../auth/sessions.ts'

type Sql = Database['$client']
type ArchivePageRow = { row: Record<string, unknown>; cursor: string }

export const workspaceArchiveFormat = 1
export const archivePageRows = 100
export const filePageRows = 10
export const fileChunkBytes = 3 * 1024 * 1024
export const largestPostgresValueBytes = 1024 ** 3
export const archiveKinds = ['member', 'chat', 'event', 'workspace_event', 'file'] as const
export type ArchiveKind = (typeof archiveKinds)[number]
export type ArchiveCounts = Record<ArchiveKind | 'file_chunk', number>
export type ArchivePage = { records: Record<string, unknown>[]; next: string | null }

export const isArchiveKind = (kind: string | undefined): kind is ArchiveKind =>
  archiveKinds.some((archiveKind) => archiveKind === kind)

const pageRowsOf = (sql: Sql, kind: ArchiveKind, workspaceId: string, after: string) => {
  if (kind === 'member')
    return sql<ArchivePageRow[]>`
      select jsonb_build_object('user_id', memberships.user_id, 'email', users.email,
        'display_name', memberships.display_name, 'role', memberships.role, 'removed_at', memberships.removed_at,
        'access_expires_at', memberships.access_expires_at) as row, memberships.user_id as cursor
      from memberships join users on users.id = memberships.user_id
      where memberships.workspace_id = ${workspaceId} and memberships.user_id > ${after}
      order by memberships.user_id limit ${archivePageRows}`
  if (kind === 'chat')
    return sql<ArchivePageRow[]>`
      select to_jsonb(chats) - 'workspace_id' as row, id as cursor from chats
      where workspace_id = ${workspaceId} and id > ${after} order by id limit ${archivePageRows}`
  if (kind === 'event')
    return sql<ArchivePageRow[]>`
      select to_jsonb(events) - 'workspace_id' as row, id as cursor from events
      where workspace_id = ${workspaceId} and id > ${after} order by id limit ${archivePageRows}`
  if (kind === 'workspace_event')
    return sql<ArchivePageRow[]>`
      select to_jsonb(workspace_events) - 'workspace_id' as row, id as cursor from workspace_events
      where workspace_id = ${workspaceId} and id > ${after} order by id limit ${archivePageRows}`
  return sql<ArchivePageRow[]>`
    select jsonb_build_object('id', id, 'chat_id', chat_id, 'message_id', message_id, 'uploader_id', uploader_id,
        'name', name, 'media_type', media_type, 'size', size, 'created_at', created_at,
        'bytes', octet_length(content), 'chunks', ceil(octet_length(content)::numeric / ${fileChunkBytes})::int,
        'sha256', encode(sha256(content), 'hex')) as row, id as cursor
    from message_attachments
    where workspace_id = ${workspaceId} and id > ${after} order by id limit ${filePageRows}`
}

export const archivePageOf = async (
  sql: Sql,
  { workspaceId, kind, after }: { workspaceId: string; kind: ArchiveKind; after: string },
): Promise<ArchivePage> => {
  const rows = await pageRowsOf(sql, kind, workspaceId, after)
  const isFull = rows.length === (kind === 'file' ? filePageRows : archivePageRows)
  return { records: rows.map(({ row }) => row), next: isFull ? (rows.at(-1)?.cursor ?? null) : null }
}

export const archiveCountsOf = async (sql: Sql | TransactionSql, workspaceId: string): Promise<ArchiveCounts> => {
  const [counts] = await sql<ArchiveCounts[]>`
    select
      (select count(*)::int from memberships where workspace_id = ${workspaceId}) as member,
      (select count(*)::int from chats where workspace_id = ${workspaceId}) as chat,
      (select count(*)::int from events where workspace_id = ${workspaceId}) as event,
      (select count(*)::int from workspace_events where workspace_id = ${workspaceId}) as workspace_event,
      (select count(*)::int from message_attachments where workspace_id = ${workspaceId}) as file,
      (select coalesce(sum(ceil(octet_length(content)::numeric / ${fileChunkBytes})), 0)::int
        from message_attachments where workspace_id = ${workspaceId}) as file_chunk`
  return counts ?? { member: 0, chat: 0, event: 0, workspace_event: 0, file: 0, file_chunk: 0 }
}

export const isSameArchiveCounts = (given: unknown, counts: ArchiveCounts) =>
  typeof given === 'object' &&
  given !== null &&
  Object.keys(given).length === Object.keys(counts).length &&
  Object.entries(counts).every(([kind, count]) => (given as Record<string, unknown>)[kind] === count)

export const archiveManifestOf = async (sql: Sql, workspaceId: string) => {
  const [workspace] = await sql<{ row: Record<string, unknown> }[]>`
    select jsonb_build_object('id', workspace_id, 'name', name, 'created_at', created_at, 'deleted_at', deleted_at)
      as row
    from workspaces where workspace_id = ${workspaceId}`
  return {
    format: workspaceArchiveFormat,
    workspace: workspace?.row ?? {},
    counts: await archiveCountsOf(sql, workspaceId),
  }
}

export const fileChunkOf = async (
  sql: Sql,
  { workspaceId, fileId, index }: { workspaceId: string; fileId: string; index: number },
) => {
  const [file] = await sql<{ bytes: number; chunk: Uint8Array }[]>`
    select octet_length(content) as bytes,
      substring(content from ${index * fileChunkBytes + 1} for ${fileChunkBytes}) as chunk
    from message_attachments where workspace_id = ${workspaceId} and id = ${fileId}`
  return file && index * fileChunkBytes < file.bytes ? file.chunk : undefined
}
