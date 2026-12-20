import type { WorkspacePlan } from '@spyria/billing/server'
import type { Database } from '@spyria/db/postgres'
import type { Sql as TransactionSql } from '../auth/sessions.ts'
import type { ArchiveCounts } from './workspace-archive.ts'

type Sql = Database['$client']
type QueryRunner = { query(text: string, params: unknown[]): Promise<unknown> }
export type OperatorAction = 'closed' | 'exported' | 'removed' | 'suspended' | 'resumed' | 'plan_set'
export type ArchiveReference = { file: string; bytes: number; sha256: string }
type OperatorLogEntry = {
  action: OperatorAction
  workspaceId: string
  archive?: ArchiveReference & { counts: ArchiveCounts }
  plan?: WorkspacePlan
}
export type OperatorLogRow = {
  action: OperatorAction | 'erased'
  workspaceId: string
  workspaceName: string
  archive: (ArchiveReference & { counts: ArchiveCounts }) | null
  plan: WorkspacePlan | null
  recordedAt: Date
}

const archiveFileMaxLength = 255
const sha256Pattern = /^[0-9a-f]{64}$/
const recordStatement = `
  insert into operator_log (action, target_workspace_id, target_workspace_name, archive, plan)
  select $1, workspace_id, name, $3::jsonb, $4::jsonb from workspaces where workspace_id = $2`

export const archiveReferenceOf = (value: unknown): ArchiveReference | undefined => {
  const { file, bytes, sha256 } = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const isReference =
    typeof file === 'string' &&
    file.length > 0 &&
    file.length <= archiveFileMaxLength &&
    !/[/\\]/.test(file) &&
    typeof bytes === 'number' &&
    Number.isSafeInteger(bytes) &&
    bytes > 0 &&
    typeof sha256 === 'string' &&
    sha256Pattern.test(sha256)
  return isReference ? { file, bytes, sha256 } : undefined
}

const parametersOf = ({ action, workspaceId, archive, plan }: OperatorLogEntry) => [
  action,
  workspaceId,
  archive === undefined ? null : JSON.stringify(archive),
  plan === undefined ? null : JSON.stringify(plan),
]

export const recordOperatorAction = async (sql: Sql | TransactionSql, entry: OperatorLogEntry) => {
  await sql.unsafe(recordStatement, parametersOf(entry))
}

export const recordOperatorActionIn = async (transaction: QueryRunner, entry: OperatorLogEntry) => {
  await transaction.query(recordStatement, parametersOf(entry))
}

export const listOperatorLog = (sql: Sql) =>
  sql<OperatorLogRow[]>`
    select action, target_workspace_id as "workspaceId", target_workspace_name as "workspaceName", archive, plan,
      recorded_at as "recordedAt"
    from operator_log order by recorded_at, id`
