import type { Database } from '@spyria/db/postgres'

type Sql = Database['$client']
type Reserved = Awaited<ReturnType<Sql['reserve']>>
type ArchiveRow = { row: Record<string, unknown> }

export const workspaceArchiveFormat = 1
const rowsPerBatch = 100
export const fileChunkBytes = 3 * 1024 * 1024
export const stalledExportMilliseconds = 5 * 60 * 1000
const encoder = new TextEncoder()

const recordsOf = async function* (kind: string, batches: AsyncIterable<ArchiveRow[]>) {
  for await (const batch of batches) for (const { row } of batch) yield { kind, ...row }
}

const fileRecordsOf = async function* (sql: Reserved, workspaceId: string) {
  const files = await sql<{ id: string }[]>`
    select id from message_attachments where workspace_id = ${workspaceId} order by created_at, id`
  for (const { id } of files) {
    const [file] = await sql<(ArchiveRow & { bytes: number })[]>`
      select jsonb_build_object('id', id, 'chat_id', chat_id, 'message_id', message_id, 'uploader_id', uploader_id,
          'name', name, 'media_type', media_type, 'size', size, 'created_at', created_at) as row,
        octet_length(content) as bytes
      from message_attachments where workspace_id = ${workspaceId} and id = ${id}`
    if (!file) continue
    const chunkCount = Math.ceil(file.bytes / fileChunkBytes)
    yield { kind: 'file', ...file.row, chunks: chunkCount }
    for (let index = 0; index < chunkCount; index++) {
      const [chunk] = await sql<{ contentBase64: string }[]>`
        select translate(encode(substring(content from ${index * fileChunkBytes + 1} for ${fileChunkBytes}), 'base64'), E'\n', '')
          as "contentBase64"
        from message_attachments where workspace_id = ${workspaceId} and id = ${id}`
      yield { kind: 'file_chunk', file_id: id, index, content_base64: chunk?.contentBase64 ?? '' }
    }
  }
}

const archiveRecordsOf = async function* (sql: Reserved, workspaceId: string) {
  yield {
    kind: 'archive',
    format: workspaceArchiveFormat,
    workspace_id: workspaceId,
    exported_at: new Date().toISOString(),
  }
  yield* recordsOf(
    'workspace',
    sql<ArchiveRow[]>`
      select jsonb_build_object('id', workspace_id, 'name', name, 'created_at', created_at, 'deleted_at', deleted_at) as row
      from workspaces where workspace_id = ${workspaceId}`.cursor(rowsPerBatch),
  )
  yield* recordsOf(
    'member',
    sql<ArchiveRow[]>`
      select jsonb_build_object('user_id', memberships.user_id, 'email', users.email,
        'display_name', memberships.display_name, 'role', memberships.role, 'removed_at', memberships.removed_at,
        'access_expires_at', memberships.access_expires_at) as row
      from memberships join users on users.id = memberships.user_id
      where memberships.workspace_id = ${workspaceId} order by users.email`.cursor(rowsPerBatch),
  )
  yield* recordsOf(
    'chat',
    sql<ArchiveRow[]>`
      select to_jsonb(chats) - 'workspace_id' as row from chats
      where workspace_id = ${workspaceId} order by created_at, id`.cursor(rowsPerBatch),
  )
  yield* recordsOf(
    'event',
    sql<ArchiveRow[]>`
      select to_jsonb(events) - 'workspace_id' as row from events
      where workspace_id = ${workspaceId} order by chat_id, seq`.cursor(rowsPerBatch),
  )
  yield* recordsOf(
    'workspace_event',
    sql<ArchiveRow[]>`
      select to_jsonb(workspace_events) - 'workspace_id' as row from workspace_events
      where workspace_id = ${workspaceId} order by created_at, id`.cursor(rowsPerBatch),
  )
  yield* fileRecordsOf(sql, workspaceId)
}

const archiveLinesOf = async function* (sql: Sql, workspaceId: string) {
  const reserved = await sql.reserve()
  try {
    await reserved`begin isolation level repeatable read read only`
    for await (const record of archiveRecordsOf(reserved, workspaceId))
      yield encoder.encode(`${JSON.stringify(record)}\n`)
  } finally {
    await reserved`rollback`.catch(() => undefined)
    reserved.release()
  }
}

export class ExportStalled extends Error {
  constructor() {
    super('The archive was not read for too long, so its export ended')
  }
}

export const archiveLinesStreamOf = (
  sql: Sql,
  workspaceId: string,
  { stalledAfterMilliseconds = stalledExportMilliseconds } = {},
) => {
  const lines = archiveLinesOf(sql, workspaceId)
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const end = async () => {
    clearTimeout(stallTimer)
    await lines.return(undefined)
  }
  return new ReadableStream<BufferSource>({
    pull: async (controller) => {
      clearTimeout(stallTimer)
      const { done, value } = await lines.next()
      if (done) return controller.close()
      controller.enqueue(value)
      stallTimer = setTimeout(() => {
        void end()
          .then(() => controller.error(new ExportStalled()))
          .catch(() => undefined)
      }, stalledAfterMilliseconds)
    },
    cancel: end,
  })
}

export const workspaceArchiveOf = (sql: Sql, workspaceId: string) =>
  archiveLinesStreamOf(sql, workspaceId).pipeThrough(new CompressionStream('gzip'))
