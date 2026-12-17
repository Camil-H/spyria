import type { Database } from '@spyria/db/postgres'

type Sql = Database['$client']
type Reserved = Awaited<ReturnType<Sql['reserve']>>
type ArchiveRow = { row: Record<string, unknown> }

export const workspaceArchiveFormat = 1
const rowsPerBatch = 500
const filesPerBatch = 10
const encoder = new TextEncoder()

const recordsOf = async function* (kind: string, batches: AsyncIterable<ArchiveRow[]>) {
  for await (const batch of batches) for (const { row } of batch) yield { kind, ...row }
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
  yield* recordsOf(
    'file',
    sql<ArchiveRow[]>`
      select to_jsonb(message_attachments) - 'workspace_id' - 'content'
        || jsonb_build_object('content_base64', encode(content, 'base64')) as row
      from message_attachments where workspace_id = ${workspaceId} order by created_at, id`.cursor(filesPerBatch),
  )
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

export const workspaceArchiveOf = (sql: Sql, workspaceId: string) => {
  const lines = archiveLinesOf(sql, workspaceId)
  return new ReadableStream<BufferSource>({
    pull: async (controller) => {
      const { done, value } = await lines.next()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel: async () => {
      await lines.return(undefined)
    },
  }).pipeThrough(new CompressionStream('gzip'))
}
