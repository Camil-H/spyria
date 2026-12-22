import {
  appendWorkspaceEvent,
  historySettingOf,
  keepPullRequestRecordsOf,
  lockHistorySetting,
  setHistoryDays,
} from '@spyria/db/server-writes'
import { type Transact, workspacePermissionsOf } from '@spyria/db/zero-queries'
import { historyJobType, memberActor, systemActor, type WorkspaceId } from '@spyria/kernel'
import type { ExpiringHistoryTransactor, HistorySettingsTransactor } from '../contracts/history.ts'
import { historyRunActorId } from '../domain/history.ts'

const noSetting = { periodDays: null, chosenDays: null, plan: null }
const messageEventTypes = [
  'message.edited',
  'message.deleted',
  'message.step_changed',
  'message.picked_up',
  'message.requeued',
]
const isExpiringMessage = (before: string) => `history_dated_at < ${before} and not exists(
  select 1 from events where events.workspace_id = messages.workspace_id and events.id = messages.id
    and is_session_state_event(events.type, events.payload))`

export const createPostgresHistorySettingsTransactor = (
  transact: Transact,
  workspaceId: WorkspaceId,
): HistorySettingsTransactor => ({
  run: (work) =>
    transact(async (tx) =>
      work({
        permissions: (memberId) => workspacePermissionsOf(tx, workspaceId, memberId),
        read: async () => (await historySettingOf(tx, workspaceId)) ?? noSetting,
        lock: async () => (await lockHistorySetting(tx, workspaceId)) ?? noSetting,
        choose: async (days, actorId) => {
          await setHistoryDays(tx, workspaceId, days)
          await appendWorkspaceEvent(tx, {
            workspaceId,
            type: 'history.period_changed',
            actor: memberActor(actorId),
            payload: { periodDays: days },
          })
        },
      }),
    ),
})

export const createPostgresExpiringHistoryTransactor = (
  transact: Transact,
  workspaceId: WorkspaceId,
): ExpiringHistoryTransactor => ({
  run: (work) =>
    transact(async (tx) => {
      const query = async <Row>(statement: string, parameters: unknown[] = []) =>
        [...(await tx.dbTransaction.query(statement, [workspaceId, ...parameters]))] as Row[]
      const deletedCount = async (statement: string, parameters: unknown[]) =>
        (
          await query(
            `with deleted as (${statement} returning 1) select count(*)::int as count from deleted`,
            parameters,
          )
        ).map((row) => (row as { count: number }).count)[0] ?? 0
      const deletedEventCount = async (statement: string, parameters: unknown[]) =>
        (
          await query<{ count: number }>(
            `with deleted as (${statement} returning chat_id, seq),
               expired as (select chat_id, max(seq) as seq from deleted group by chat_id),
               raised as (
                 update chats set last_expired_seq = greatest(chats.last_expired_seq, expired.seq) from expired
                 where chats.workspace_id = $1 and chats.id = expired.chat_id)
             select count(*)::int as count from deleted`,
            parameters,
          )
        )[0]?.count ?? 0
      await query(`select set_config('spyria.expiring_history', $1, true)`)
      return work({
        keepHistoryAfterBillingChange: async () => {
          await query('select keep_history_after_billing_change($1)')
        },
        markHiddenHistory: async (limit) =>
          (await query<{ count: number }>('select mark_history_hidden($1, $2)::int as count', [limit]))[0]?.count ?? 0,
        deletionCutoff: async () => {
          const [cutoff] = await query<{ before: Date | null }>('select history_deleted_before($1) as before')
          return cutoff?.before ? new Date(cutoff.before) : null
        },
        deleteExpiredMessages: async (limit, before) => {
          const expired = await query<{ id: string; chatId: string }>(
            `select id, chat_id as "chatId" from messages where workspace_id = $1 and ${isExpiringMessage('$2')}
             order by history_dated_at, id limit $3`,
            [before.toISOString(), limit],
          )
          if (expired.length === 0) return { messages: 0, attachments: 0 }
          const chatIds = [...new Set(expired.map((row) => row.chatId))]
          await query('select 1 from chats where workspace_id = $1 and id = any($2::text[]) order by id for update', [
            chatIds,
          ])
          const ids = (
            await query<{ id: string }>(
              `select id from messages where workspace_id = $1 and id = any($2::text[])
               and ${isExpiringMessage('$3')} order by id for update`,
              [expired.map((row) => row.id), before.toISOString()],
            )
          ).map((row) => row.id)
          await keepPullRequestRecordsOf(tx, workspaceId, ids)
          await deletedEventCount(
            `delete from events where workspace_id = $1
               and (type in ('message.posted', 'message.replied', 'agent.event') and id = any($2::text[])
                 or type = any($3::text[]) and (payload->>'messageId') = any($2::text[]))`,
            [ids, messageEventTypes],
          )
          const attachments = await deletedCount(
            'delete from message_attachments where workspace_id = $1 and message_id = any($2::text[])',
            [ids],
          )
          for (const statement of [
            'delete from thread_read_markers where workspace_id = $1 and thread_root_id = any($2::text[])',
            'delete from runtime_origins where workspace_id = $1 and message_id = any($2::text[])',
          ])
            await query(statement, [ids])
          const messages = await deletedCount('delete from messages where workspace_id = $1 and id = any($2::text[])', [
            ids,
          ])
          await query(
            `update messages set original_created_at = 'epoch' where workspace_id = $1
               and (thread_root_id = any($2::text[]) or reply_to_id = any($2::text[]))
               and message_original_id(kind, reply_to_id, thread_root_id) = any($2::text[])`,
            [ids],
          )
          await query('select refresh_chats_hidden_history($1, $2::text[])', [chatIds])
          return { messages, attachments }
        },
        deleteExpiredAgentEvents: (limit, before) =>
          deletedEventCount(
            `delete from events where ctid in (
               select ctid from events where workspace_id = $1 and type = 'agent.event'
                 and created_at < $3 and not is_session_state_event(type, payload)
               limit $2)`,
            [limit, before.toISOString()],
          ),
        recordExpired: ({ before, messages, attachments, agentEvents }) =>
          appendWorkspaceEvent(tx, {
            workspaceId,
            type: 'history.expired',
            actor: systemActor(historyRunActorId),
            payload: { before: before.toISOString(), messages, attachments, agentEvents },
          }).then(() => undefined),
        scheduleNextRun: async (at) => {
          await query(
            `insert into jobs (workspace_id, id, type, payload, run_at, attempts, state)
             values ($1, gen_random_uuid()::text, $2, '{}'::jsonb, $3::timestamptz, 0, 'queued')
             on conflict do nothing`,
            [historyJobType, at.toISOString()],
          )
        },
      })
    }),
})
