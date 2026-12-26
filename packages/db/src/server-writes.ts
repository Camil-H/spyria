import { context, propagation } from '@opentelemetry/api'
import type { ServerTransaction, Transaction } from '@rocicorp/zero'
import {
  type Actor,
  actorOf,
  aiProviderAllowListFrom,
  allowedModelsOf,
  type HarnessId,
  type ListedModel,
  minimumHostProtocol,
  providersOfGatewayRefs,
  reachableModelsOf,
  storedActorOf,
} from '@spyria/kernel'
import type {
  IncludedRuntimeHours,
  MachineSize,
  SubscriptionStatus,
  WarmRuntimeState,
  WorkspacePlanName,
} from './schema.ts'

const onServer = async <Row = unknown>(tx: Transaction, statement: string, parameters: unknown[]) =>
  (tx.location === 'server' ? [...(await tx.dbTransaction.query(statement, parameters))] : []) as Row[]
const firstOnServer = async <Row>(tx: Transaction, statement: string, parameters: unknown[]) =>
  (await onServer<Row>(tx, statement, parameters))[0]

export const pullRequestChangesOf = (cardCondition: string) => `
  select change.* from (
    select event.created_at, event.id, event.chat_id, event.actor_kind, event.actor, event.on_behalf_of,
      event.payload->'step' as step,
      case when event.type = 'message.posted' then 'pull_request.opened'
        else 'pull_request.' || (event.payload->'step'->>'state') end as kind,
      (event.payload->'step'->>'repository') || '#' || (event.payload->'step'->>'number') as target,
      event.type = 'message.posted' or (event.payload->'step'->>'state') is distinct from lag(event.payload->'step'->>'state') over (
        partition by event.chat_id, coalesce(event.payload->>'messageId', event.id) order by event.seq
      ) as is_recorded
    from events event
    where event.workspace_id = $1 and event.type in ('message.posted', 'message.step_changed')
      and (event.payload->'step'->>'type') = 'pull_request' and ${cardCondition}
  ) change
  where change.is_recorded`

export const keepPullRequestRecordsOf = (tx: Transaction, workspaceId: string, cardIds: readonly string[]) =>
  onServer(
    tx,
    `insert into workspace_events (workspace_id, id, type, actor_kind, actor_id, on_behalf_of, payload, created_at)
     select $1, 'pull-request-' || change.id, change.kind, change.actor_kind, change.actor, change.on_behalf_of,
       jsonb_build_object('chatId', change.chat_id, 'target', change.target, 'title', change.step->>'title',
         'state', change.step->>'state', 'url', change.step->>'url'),
       change.created_at
     from (${pullRequestChangesOf("coalesce(event.payload->>'messageId', event.id) = any($2::text[])")}) change
     on conflict (workspace_id, id) do nothing`,
    [workspaceId, cardIds],
  )

const historySettingStatement = `select history_period_days(workspaces.workspace_id) as "periodDays",
    history_days as "chosenDays", history_plan_of(plans.plan) as plan
  from workspaces left join workspace_plans plans on plans.workspace_id = workspaces.workspace_id
  where workspaces.workspace_id = $1`
type HistorySettingRow = { periodDays: number | null; chosenDays: number | null; plan: WorkspacePlanName | null }

export const historySettingOf = (tx: Transaction, workspaceId: string) =>
  firstOnServer<HistorySettingRow>(tx, historySettingStatement, [workspaceId])

export const lockHistorySetting = (tx: Transaction, workspaceId: string) =>
  firstOnServer<HistorySettingRow>(tx, `${historySettingStatement} for no key update of workspaces`, [workspaceId])

export const setHistoryDays = (tx: Transaction, workspaceId: string, days: number | null) =>
  onServer(tx, 'update workspaces set history_days = $2 where workspace_id = $1', [workspaceId, days])

export const insertLlmCredential = (
  tx: Transaction,
  credential: { workspaceId: string; id: string; userId: string; provider: string; last4: string; secretRef: string },
) =>
  onServer(
    tx,
    'insert into llm_credentials (workspace_id, id, user_id, provider, last4, secret_ref) values ($1, $2, $3, $4, $5, $6)',
    [
      credential.workspaceId,
      credential.id,
      credential.userId,
      credential.provider,
      credential.last4,
      credential.secretRef,
    ],
  )

const credentialRefs = 'select secret_ref as ref from llm_credentials where workspace_id = $1'

export const gatewayKeyRefsOf = async (tx: Transaction, workspaceId: string, userId: string) =>
  (await onServer<{ ref: string }>(tx, `${credentialRefs} and user_id = $2`, [workspaceId, userId])).map(
    (row) => row.ref,
  )

export const gatewayKeyRefOf = async (tx: Transaction, workspaceId: string, id: string) =>
  (await firstOnServer<{ ref: string }>(tx, `${credentialRefs} and id = $2`, [workspaceId, id]))?.ref

export const virtualKeyIdOf = async (tx: Transaction, workspaceId: string, userId: string) =>
  (
    await firstOnServer<{ id: string | null }>(
      tx,
      'select virtual_key_id as id from member_gateway_keys where workspace_id = $1 and user_id = $2',
      [workspaceId, userId],
    )
  )?.id ?? undefined

export const virtualKeyNameOf = async (tx: Transaction, workspaceId: string, userId: string) =>
  (
    await firstOnServer<{ name: string }>(
      tx,
      'select virtual_key_name as name from member_gateway_keys where workspace_id = $1 and user_id = $2',
      [workspaceId, userId],
    )
  )?.name

export const reserveVirtualKeyName = async (tx: Transaction, workspaceId: string, userId: string) =>
  (
    await firstOnServer<{ name: string }>(
      tx,
      `insert into member_gateway_keys (workspace_id, user_id, virtual_key_name)
       values ($1, $2, 'vk_' || gen_random_uuid())
       on conflict (workspace_id, user_id) do update set virtual_key_name = member_gateway_keys.virtual_key_name
       returning virtual_key_name as name`,
      [workspaceId, userId],
    )
  )?.name

export const virtualKeyIdsIn = (tx: Transaction, workspaceId: string) =>
  onServer<{ memberId: string; virtualKeyId: string }>(
    tx,
    `select user_id as "memberId", virtual_key_id as "virtualKeyId" from member_gateway_keys
     join memberships using (workspace_id, user_id)
     where workspace_id = $1 and removed_at is null and virtual_key_id is not null`,
    [workspaceId],
  )

let listedModels: () => readonly ListedModel[] = () => []
export const setModelDirectory = (directory: typeof listedModels) => {
  listedModels = directory
}
export const listedModelsOf = () => listedModels()
export const aiProviderAllowListOf = async (tx: Transaction, workspaceId: string) =>
  aiProviderAllowListFrom(
    (
      await firstOnServer<{ allowList: unknown }>(
        tx,
        'select ai_provider_allow_list as "allowList" from workspaces where workspace_id = $1',
        [workspaceId],
      )
    )?.allowList,
  )
export const memberModelsOf = async (tx: Transaction, workspaceId: string, userId: string) =>
  tx.location === 'server'
    ? allowedModelsOf(
        await aiProviderAllowListOf(tx, workspaceId),
        reachableModelsOf(providersOfGatewayRefs(await gatewayKeyRefsOf(tx, workspaceId, userId))),
      )
    : undefined

export const setVirtualKeyId = (tx: Transaction, workspaceId: string, userId: string, id: string | null) =>
  id === null
    ? onServer(tx, 'delete from member_gateway_keys where workspace_id = $1 and user_id = $2', [workspaceId, userId])
    : onServer(
        tx,
        `insert into member_gateway_keys (workspace_id, user_id, virtual_key_id, virtual_key_name)
         values ($1, $2, $3, 'vk_' || gen_random_uuid())
         on conflict (workspace_id, user_id) do update set virtual_key_id = excluded.virtual_key_id`,
        [workspaceId, userId, id],
      )

export const lockMembership = (tx: Transaction, workspaceId: string, userId: string) =>
  onServer(tx, 'select 1 from memberships where workspace_id = $1 and user_id = $2 and removed_at is null for update', [
    workspaceId,
    userId,
  ])

export const lockWorkspaceRole = (tx: Transaction, workspaceId: string, id: string) =>
  onServer(tx, 'select 1 from workspace_roles where workspace_id = $1 and id = $2 for update', [workspaceId, id])

export const lockWorkspace = (tx: Transaction, workspaceId: string) =>
  onServer(tx, 'select 1 from workspaces where workspace_id = $1 for update', [workspaceId])

export const lockWorkspacePlanName = async (tx: Transaction, workspaceId: string) =>
  (
    await firstOnServer<{ plan: WorkspacePlanName }>(
      tx,
      'select plan from workspace_plans where workspace_id = $1 for update',
      [workspaceId],
    )
  )?.plan

export const saveWorkspacePlan = async (
  tx: Transaction,
  workspaceId: string,
  { plan, includedRuntimeHours }: { plan: WorkspacePlanName; includedRuntimeHours: IncludedRuntimeHours | null },
  selfServeCreatorId: string | null,
) => {
  await onServer(
    tx,
    `insert into workspace_plans (workspace_id, plan, included_runtime_hours, self_serve_creator_id, changed_at)
     values ($1, $2, $3::jsonb, $4, now())
     on conflict (workspace_id) do update
     set plan = excluded.plan, included_runtime_hours = excluded.included_runtime_hours, changed_at = excluded.changed_at`,
    [
      workspaceId,
      plan,
      includedRuntimeHours === null ? null : JSON.stringify(includedRuntimeHours),
      selfServeCreatorId,
    ],
  )
  await recordWorkspacePlanChange(tx, workspaceId)
}

export const lockWorkspaceSubscriptionStatus = async (tx: Transaction, workspaceId: string) => {
  const plan = await firstOnServer<{ hasSubscription: boolean; status: SubscriptionStatus | null }>(
    tx,
    `select provider_subscription_id is not null as "hasSubscription", subscription_status as status
     from workspace_plans where workspace_id = $1 for update`,
    [workspaceId],
  )
  return plan?.hasSubscription ? plan.status : undefined
}

export const detachWorkspaceSubscription = (tx: Transaction, workspaceId: string) =>
  onServer(
    tx,
    `update workspace_plans set provider_subscription_id = null, subscription_status = null where workspace_id = $1`,
    [workspaceId],
  )
export const hasStarterCreatedBy = async (tx: Transaction, creatorId: string) =>
  (
    await onServer(tx, "select 1 from workspace_plans where self_serve_creator_id = $1 and plan = 'starter' limit 1", [
      creatorId,
    ])
  ).length > 0

export const lockInvitation = (tx: Transaction, workspaceId: string, id: string) =>
  onServer(tx, 'select 1 from invitations where workspace_id = $1 and id = $2 for update', [workspaceId, id])

export const lockOpenInvitation = (tx: Transaction, workspaceId: string, email: string) =>
  onServer(
    tx,
    'select 1 from invitations where workspace_id = $1 and email = $2 and revoked_at is null and accepted_at is null for update',
    [workspaceId, email],
  )

export const lockActiveAdminIds = async (tx: Transaction, workspaceId: string) =>
  (
    await onServer<{ userId: string }>(
      tx,
      `select user_id as "userId" from memberships where workspace_id = $1 and role = 'admin' and removed_at is null
       order by user_id for update`,
      [workspaceId],
    )
  ).map((row) => row.userId)

export const verifiedDomainClaimsOn = (tx: Transaction, workspaceId: string, domain: string) =>
  onServer<{ workspaceId: string; domain: string }>(
    tx,
    `select workspace_id as "workspaceId", domain from domain_claims join workspaces using (workspace_id)
     where verified_at is not null and workspaces.deleted_at is null and (workspace_id = $1 or domain = $2)`,
    [workspaceId, domain],
  )

export const enforcesSsoOn = async (tx: Transaction, workspaceId: string) =>
  (await onServer(tx, 'select 1 from workspace_sso where workspace_id = $1', [workspaceId])).length > 0

const deleteMemberSessions = (tx: Transaction, workspaceId: string, userId: string) =>
  onServer(tx, 'delete from sessions where workspace_id = $1 and user_id = $2', [workspaceId, userId])

export const signOutMemberEverywhere = async (tx: Transaction, workspaceId: string, userId: string) => {
  await deleteMemberSessions(tx, workspaceId, userId)
  await onServer(
    tx,
    `insert into member_sign_outs (workspace_id, user_id, signed_out_at) values ($1, $2, now())
     on conflict (workspace_id, user_id) do update set signed_out_at = excluded.signed_out_at`,
    [workspaceId, userId],
  )
}

export const deleteGitHubConnection = (tx: Transaction, workspaceId: string, userId: string) =>
  onServer(tx, 'delete from github_connections where workspace_id = $1 and user_id = $2', [workspaceId, userId])

export const appendWorkspaceEvent = (
  tx: Transaction,
  event: { workspaceId: string; type: string; actor: Actor; payload: object },
) => {
  const actor = storedActorOf(event.actor)
  return onServer(
    tx,
    `insert into workspace_events (workspace_id, id, type, actor_kind, actor_id, on_behalf_of, payload, created_at)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz)`,
    [
      event.workspaceId,
      crypto.randomUUID(),
      event.type,
      actor.kind,
      actor.id,
      actor.onBehalfOf,
      JSON.stringify(event.payload),
      new Date().toISOString(),
    ],
  )
}

const traceContextOf = (delayMilliseconds: number) => {
  const carrier: Record<string, string> = {}
  if (delayMilliseconds === 0) propagation.inject(context.active(), carrier)
  return carrier
}

export const isWithdrawingServedKeyOf = async (
  tx: Transaction,
  job: { workspaceId: string; userId: string; type: string },
) =>
  (
    await firstOnServer<{ isOnTheWay: boolean }>(
      tx,
      `select exists (
        select 1 from jobs
        where state in ('queued', 'running') and workspace_id = $1 and type = $2
          and payload->>'memberId' = $3 and payload->>'withdrawsServedKey' = 'true'
      ) as "isOnTheWay"`,
      [job.workspaceId, job.type, job.userId],
    )
  )?.isOnTheWay === true

export const enqueueJob = (
  tx: Transaction,
  job: {
    workspaceId: string
    type: string
    payload: object
    delayMilliseconds: number
    serialKey?: string
    bringsQueuedForward?: boolean
  },
) =>
  onServer(
    tx,
    `insert into jobs (workspace_id, id, type, payload, run_at, attempts, state, serial_key) values ($1, $2, $3, $4::jsonb, now() + make_interval(secs => $5::double precision / 1000), 0, 'queued', $6) ${
      job.bringsQueuedForward
        ? `on conflict (workspace_id, serial_key) where serial_key is not null and state = 'queued'
           do update set run_at = least(jobs.run_at, excluded.run_at), attempts = 0, payload = excluded.payload`
        : 'on conflict do nothing'
    }`,
    [
      job.workspaceId,
      crypto.randomUUID(),
      job.type,
      JSON.stringify({ ...job.payload, ...traceContextOf(job.delayMilliseconds) }),
      job.delayMilliseconds,
      job.serialKey ?? null,
    ],
  )

const secretHashColumns = { claimCode: 'claim_code_hash', token: 'token_hash' }
type RuntimeHostSecret = keyof typeof secretHashColumns
type RuntimeHostKey = { workspaceId: string; id: string }

export const setRuntimeHostSecretHash = (
  tx: Transaction,
  host: RuntimeHostKey,
  secret: RuntimeHostSecret,
  hash: string | null,
) =>
  onServer(tx, `update runtime_hosts set ${secretHashColumns[secret]} = $3 where workspace_id = $1 and id = $2`, [
    host.workspaceId,
    host.id,
    hash,
  ])

export const lockRuntimeHost = (tx: Transaction, workspaceId: string, id: string) =>
  onServer(tx, 'select 1 from runtime_hosts where workspace_id = $1 and id = $2 for update', [workspaceId, id])

export const refreshMachineCounts = async (tx: Transaction, workspaceId: string) => {
  await onServer(
    tx,
    'insert into machine_counts (workspace_id, machines, claude_code, codex) values ($1, 0, 0, 0) on conflict do nothing',
    [workspaceId],
  )
  await onServer(tx, 'select 1 from machine_counts where workspace_id = $1 for update', [workspaceId])
  await onServer(
    tx,
    `with counted as (
       select count(*)::int as machines, count(*) filter (where capacity->'signedIn' ? 'claude-code')::int as claude_code,
         count(*) filter (where capacity->'signedIn' ? 'codex')::int as codex
       from runtime_hosts where workspace_id = $1 and owner_id is not null and removed_at is null)
     update machine_counts set (machines, claude_code, codex) = (counted.machines, counted.claude_code, counted.codex)
     from counted where machine_counts.workspace_id = $1
       and (machine_counts.machines, machine_counts.claude_code, machine_counts.codex)
         is distinct from (counted.machines, counted.claude_code, counted.codex)`,
    [workspaceId],
  )
}

export const expireRuntimeHostClaims = (tx: Transaction, workspaceId: string, now: number) =>
  onServer(
    tx,
    `update runtime_hosts set status = 'expired'
     where workspace_id = $1 and status = 'waiting' and claim_expires_at <= to_timestamp($2::double precision / 1000)`,
    [workspaceId, now],
  )

export const workspaceOfRuntimeHostSecretHash = async (tx: Transaction, secret: RuntimeHostSecret, hash: string) =>
  (
    await firstOnServer<{ workspaceId: string }>(
      tx,
      `select workspace_id as "workspaceId" from runtime_hosts where ${secretHashColumns[secret]} = $1`,
      [hash],
    )
  )?.workspaceId

export const findRuntimeHostBySecretHash = (tx: Transaction, secret: RuntimeHostSecret, hash: string) =>
  firstOnServer<RuntimeHostKey & { claimed: boolean }>(
    tx,
    `select workspace_id as "workspaceId", id, token_hash is not null as claimed from runtime_hosts where ${secretHashColumns[secret]} = $1 for update`,
    [hash],
  )

const runtimeLocks = {
  id: 'id = $2 for update',
  chat: 'chat_id = $2 for update',
  host: "host_id = $2 and state <> 'removed' for update",
  waitingOnHost: `(host_id = $2 and state <> 'removed' or failure in ('no_host', 'host_out_of_date', 'no_capacity') and chat_id in (
    select chats.id from chats join runtime_hosts on runtime_hosts.workspace_id = chats.workspace_id
      and runtime_hosts.owner_id = chats.owner_user_id
    where chats.workspace_id = $1 and chats.local_session and runtime_hosts.id = $2)
    or host_id is null and failure in ('no_host', 'no_capacity') and chat_id in (
      select chats.id from chats join runtime_hosts on runtime_hosts.workspace_id = chats.workspace_id
      where chats.workspace_id = $1 and chats.local_session is not true and runtime_hosts.id = $2
        and runtime_hosts.owner_id is null)) for update`,
  idle: `(state = 'running' and last_active_at < to_timestamp($2::double precision / 1000)
      and not exists (select 1 from chats where chats.workspace_id = runtimes.workspace_id
        and chats.id = runtimes.chat_id and chats.agent_turn_message_id is not null)
    or (state = 'stopped' or state = 'failed' and host_id is not null)
      and last_active_at < to_timestamp($3::double precision / 1000)) for update skip locked`,
  abandoned: `state in ('creating', 'starting', 'installing', 'stopping', 'removing')
    and state_changed_at < to_timestamp($2::double precision / 1000) for update skip locked`,
}

export const lockRuntimes = async (
  tx: Transaction,
  workspaceId: string,
  scope: keyof typeof runtimeLocks,
  ...keys: (string | number)[]
) => {
  if (scope === 'chat')
    await onServer(tx, 'select 1 from chats where workspace_id = $1 and id = $2 for update', [workspaceId, ...keys])
  const rows = await onServer<{ id: string }>(
    tx,
    `select id from runtimes where workspace_id = $1 and ${runtimeLocks[scope]}`,
    [workspaceId, ...keys],
  )
  return rows.map((row) => row.id)
}

const hostLoads = `select id as "hostId", status = 'online' and protocol_version >= ${minimumHostProtocol}
    and (machine_state is null or machine_state = 'running' and machine_desired_state = 'running') as online,
    status = 'online' and protocol_version < ${minimumHostProtocol} as "outOfDate", coalesce((capacity->>'cap')::int, 0) as cap,
    (select count(*)::int from runtimes where runtimes.workspace_id = runtime_hosts.workspace_id
       and runtimes.host_id = runtime_hosts.id and runtimes.state in ('creating', 'starting', 'installing', 'running', 'stopping')
    ) + (select count(*)::int from warm_runtimes where warm_runtimes.workspace_id = runtime_hosts.workspace_id
       and warm_runtimes.host_id = runtime_hosts.id and warm_runtimes.state <> 'failed') as running
  from runtime_hosts where workspace_id = $1 and removed_at is null`
type HostLoadRow = { hostId: string; online: boolean; outOfDate: boolean; cap: number; running: number }

// Counted after the lock, in its own statement: in read committed, a statement that waits on `for update` keeps the
// snapshot it started with, so its counts would miss the runtimes placed by the transaction it waited for.
const lockedHostLoads = async (tx: Transaction, hostFilter: string, parameters: string[]) => {
  await onServer(
    tx,
    `select 1 from runtime_hosts where workspace_id = $1 and removed_at is null and ${hostFilter} order by id for update`,
    parameters,
  )
  return onServer<HostLoadRow>(tx, `${hostLoads} and ${hostFilter} order by id`, parameters)
}

export const lockRuntimeHostLoads = (tx: Transaction, workspaceId: string, chatId: string) =>
  lockedHostLoads(
    tx,
    `owner_id is not distinct from
       (select case when local_session then owner_user_id end from chats where workspace_id = $1 and id = $2)`,
    [workspaceId, chatId],
  )

export const lockWorkspaceHostLoads = (tx: Transaction, workspaceId: string) =>
  lockedHostLoads(tx, 'owner_id is null', [workspaceId])

export type WarmRuntimeRow = {
  workspaceId: string
  id: string
  repository: string
  setupCommand: string
  hostId: string
  state: WarmRuntimeState
  image: string
  apiKeyId: string
  baseBranch: string | null
  agentVersion: string | null
  agentProtocolVersion: number | null
  createdAt: number
  stateChangedAt: number
}
const warmRuntimeColumns = `workspace_id as "workspaceId", id, repository, setup_command as "setupCommand",
  host_id as "hostId", state, image, api_key_id as "apiKeyId", base_branch as "baseBranch",
  agent_version as "agentVersion", agent_protocol_version as "agentProtocolVersion",
  (extract(epoch from created_at) * 1000)::float8 as "createdAt",
  (extract(epoch from state_changed_at) * 1000)::float8 as "stateChangedAt"`
const warmRuntimeLocks = {
  all: 'true order by id for update',
  id: 'id = $2 for update',
  claimable: `repository = $2 and base_branch = $3 and setup_command = $4 and image = $5 and state = 'ready'
    and host_id not in (select id from runtime_hosts where workspace_id = $1 and machine_state is not null
      and (machine_state <> 'running' or machine_desired_state <> 'running'))
    order by created_at limit 1 for update skip locked`,
  host: 'host_id = $2 order by id for update',
}

export const lockWarmRuntimes = (
  tx: Transaction,
  workspaceId: string,
  scope: keyof typeof warmRuntimeLocks,
  ...keys: string[]
) =>
  onServer<WarmRuntimeRow>(
    tx,
    `select ${warmRuntimeColumns} from warm_runtimes where workspace_id = $1 and ${warmRuntimeLocks[scope]}`,
    [workspaceId, ...keys],
  )

export const findWarmRuntimes = (tx: Transaction, workspaceId: string, ids: readonly string[]) =>
  onServer<WarmRuntimeRow>(
    tx,
    `select ${warmRuntimeColumns} from warm_runtimes where workspace_id = $1 and id = any($2::text[])`,
    [workspaceId, ids],
  )

const warmRuntimeValuesOf = (warm: WarmRuntimeRow) => [
  warm.workspaceId,
  warm.id,
  warm.repository,
  warm.setupCommand,
  warm.hostId,
  warm.state,
  warm.image,
  warm.apiKeyId,
  warm.baseBranch,
  warm.agentVersion,
  warm.agentProtocolVersion,
  warm.createdAt,
  warm.stateChangedAt,
]

export const insertWarmRuntime = (tx: Transaction, warm: WarmRuntimeRow) =>
  onServer(
    tx,
    `insert into warm_runtimes (workspace_id, id, repository, setup_command, host_id, state, image, api_key_id,
       base_branch, agent_version, agent_protocol_version, created_at, state_changed_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
       to_timestamp($12::double precision / 1000), to_timestamp($13::double precision / 1000))`,
    warmRuntimeValuesOf(warm),
  )

export const updateWarmRuntime = (tx: Transaction, warm: WarmRuntimeRow) =>
  onServer(
    tx,
    `update warm_runtimes set repository = $3, setup_command = $4, host_id = $5, state = $6, image = $7,
       api_key_id = $8, base_branch = $9, agent_version = $10, agent_protocol_version = $11,
       created_at = to_timestamp($12::double precision / 1000),
       state_changed_at = to_timestamp($13::double precision / 1000)
     where workspace_id = $1 and id = $2`,
    warmRuntimeValuesOf(warm),
  )

export const deleteWarmRuntime = (tx: Transaction, workspaceId: string, id: string) =>
  onServer(tx, 'delete from warm_runtimes where workspace_id = $1 and id = $2', [workspaceId, id])

export const openCreatedHostPeriod = (
  tx: Transaction,
  period: { workspaceId: string; id: string; hostId: string; size: string; startedAt: number },
) =>
  onServer(
    tx,
    `insert into created_host_periods (workspace_id, id, host_id, size, started_at)
      values ($1, $2, $3, $4, to_timestamp($5::double precision / 1000))
      on conflict (workspace_id, host_id) where stopped_at is null do nothing`,
    [period.workspaceId, period.id, period.hostId, period.size, period.startedAt],
  )

export const closeCreatedHostPeriod = (tx: Transaction, host: RuntimeHostKey, stoppedAt: number) =>
  onServer(
    tx,
    `update created_host_periods set stopped_at = greatest(started_at, to_timestamp($3::double precision / 1000))
      where workspace_id = $1 and host_id = $2 and stopped_at is null`,
    [host.workspaceId, host.id, stoppedAt],
  )

const createdHostHoursStatement = `
  select workspace_id as "workspaceId", size,
    sum(extract(epoch from least(coalesce(stopped_at, $3::timestamptz), $3::timestamptz)
      - greatest(started_at, $2::timestamptz)) / 3600)::float8 as hours
  from created_host_periods
  where workspace_id = any($1::text[]) and started_at < $3::timestamptz
    and coalesce(stopped_at, $3::timestamptz) > $2::timestamptz
  group by workspace_id, size`

export const createdHostHoursOf = (tx: Transaction, workspaceId: string, from: Date, to: Date) =>
  onServer<{ workspaceId: string; size: string; hours: number }>(tx, createdHostHoursStatement, [
    [workspaceId],
    from.toISOString(),
    to.toISOString(),
  ])

const teamRunsStatement = `
  with counted_until as (
    select least($3::timestamptz, now()) as until
  ), plan_spans as (
    select plan, changed_at as span_start,
      coalesce(lead(changed_at) over (order by changed_at), 'infinity'::timestamptz) as span_end
    from workspace_plan_changes where workspace_id = $1
  ), team_runs as (
    select period.size,
      greatest(period.started_at, span.span_start, $2::timestamptz) as run_start,
      least(coalesce(period.stopped_at, counted.until), span.span_end, counted.until) as run_end
    from created_host_periods period
    join plan_spans span on span.plan = 'team'
    cross join counted_until counted
    where period.workspace_id = $1 and period.started_at < counted.until
      and coalesce(period.stopped_at, counted.until) > $2::timestamptz
  )`

export const teamHostSecondsOf = (tx: Transaction, workspaceId: string, from: Date, until: Date) =>
  onServer<{ size: MachineSize; seconds: number }>(
    tx,
    `${teamRunsStatement}
    select size, floor(sum(extract(epoch from run_end - run_start)))::int as seconds
    from team_runs where run_end > run_start group by size`,
    [workspaceId, from.toISOString(), until.toISOString()],
  )

export const lastTeamHostSecondOf = async (tx: Transaction, workspaceId: string) => {
  const [last] = await onServer<{ at: number | null }>(
    tx,
    `${teamRunsStatement}
    select (extract(epoch from max(run_end)) * 1000)::float8 as at from team_runs where run_end > run_start`,
    [workspaceId, '-infinity', 'infinity'],
  )
  return last?.at == null ? null : new Date(last.at)
}

export const lockNextUnsentRuntimeReport = (
  tx: Transaction,
  workspaceId: string,
  { after, attemptedSince }: { after: { day: Date; size: string } | undefined; attemptedSince: Date },
) =>
  firstOnServer<{ day: number; size: MachineSize; seconds: number }>(
    tx,
    `select (extract(epoch from day) * 1000)::float8 as day, size, seconds from runtime_usage_reports
      where workspace_id = $1 and sent_at is null and (attempted_at is null or attempted_at > $4::timestamptz)
        and ($2::timestamptz is null or (day, size) > ($2::timestamptz, $3::text))
      order by day, size limit 1 for update skip locked`,
    [workspaceId, after?.day.toISOString() ?? null, after?.size ?? null, attemptedSince.toISOString()],
  )

export const recordWorkspacePlanChange = (tx: Transaction, workspaceId: string) =>
  onServer(
    tx,
    `with latest as (
        select plan, changed_at from workspace_plan_changes where workspace_id = $1 order by changed_at desc limit 1)
      insert into workspace_plan_changes (workspace_id, changed_at, plan)
      select workspace_id,
        greatest(clock_timestamp(), (select changed_at from latest) + interval '1 microsecond'), plan
      from workspace_plans
      where workspace_id = $1 and plan is distinct from (select plan from latest)`,
    [workspaceId],
  )

const serverOnlyRuntimeColumns = {
  llmTokenHash: 'llm_token_hash',
  agentConversation: 'agent_conversation_id',
  workspaceSnapshot: 'workspace_snapshot',
  apiKeyId: 'api_key_id',
}
type ServerOnlyRuntimeColumn = keyof typeof serverOnlyRuntimeColumns

export const serverOnlyRuntimeValueOf = async (
  tx: Transaction,
  workspaceId: string,
  runtimeId: string,
  column: ServerOnlyRuntimeColumn,
) =>
  (
    await firstOnServer<{ value: string | null }>(
      tx,
      `select ${serverOnlyRuntimeColumns[column]} as value from runtimes where workspace_id = $1 and id = $2`,
      [workspaceId, runtimeId],
    )
  )?.value ?? undefined

export const setServerOnlyRuntimeValue = (
  tx: Transaction,
  workspaceId: string,
  runtimeId: string,
  column: ServerOnlyRuntimeColumn,
  value: string | null,
) =>
  onServer(tx, `update runtimes set ${serverOnlyRuntimeColumns[column]} = $3 where workspace_id = $1 and id = $2`, [
    workspaceId,
    runtimeId,
    value,
  ])

export const rememberAgentConversation = async (
  tx: Transaction,
  workspaceId: string,
  runtimeId: string,
  conversationId: string,
) =>
  (
    await firstOnServer<{ id: string | null }>(
      tx,
      `update runtimes set agent_conversation_id = coalesce(agent_conversation_id, $3)
       where workspace_id = $1 and id = $2 returning agent_conversation_id as id`,
      [workspaceId, runtimeId, conversationId],
    )
  )?.id ?? conversationId

export const advanceChatReadMarker = async (
  tx: Transaction,
  marker: { workspaceId: string; userId: string; chatId: string; lastReadSeq: number },
) => {
  await onServer(
    tx,
    `insert into read_markers (workspace_id, user_id, chat_id, last_read_seq) values ($1, $2, $3, $4)
     on conflict (workspace_id, user_id, chat_id)
     do update set last_read_seq = greatest(read_markers.last_read_seq, excluded.last_read_seq)`,
    [marker.workspaceId, marker.userId, marker.chatId, marker.lastReadSeq],
  )
}

export const advanceThreadReadMarker = async (
  tx: Transaction,
  marker: { workspaceId: string; userId: string; chatId: string; threadRootId: string; lastReadSeq: number },
) => {
  await onServer(
    tx,
    `insert into thread_read_markers (workspace_id, user_id, chat_id, thread_root_id, last_read_seq)
     values ($1, $2, $3, $4, $5)
     on conflict (workspace_id, user_id, thread_root_id)
     do update set last_read_seq = greatest(thread_read_markers.last_read_seq, excluded.last_read_seq)`,
    [marker.workspaceId, marker.userId, marker.chatId, marker.threadRootId, marker.lastReadSeq],
  )
}

export const lockChat = (tx: Transaction, workspaceId: string, chatId: string) =>
  onServer(tx, 'select 1 from chats where workspace_id = $1 and id = $2 for update', [workspaceId, chatId])

export const lockChatTurn = async (tx: Transaction, workspaceId: string, chatId: string) =>
  (
    await firstOnServer<{ turnMessageId: string | null }>(
      tx,
      `select agent_turn_message_id as "turnMessageId" from chats where workspace_id = $1 and id = $2 for update`,
      [workspaceId, chatId],
    )
  )?.turnMessageId ?? null

export const setChatTurnPrompter = (tx: Transaction, workspaceId: string, chatId: string, prompterId: string | null) =>
  onServer(
    tx,
    `update chats set agent_turn_prompter_id = $3, agent_turn_failure = case when $3::text is null then agent_turn_failure end
     where workspace_id = $1 and id = $2`,
    [workspaceId, chatId, prompterId],
  )

export const chatTurnOf = (tx: Transaction, workspaceId: string, chatId: string) =>
  firstOnServer<{
    promptId: string | null
    prompterId: string | null
    ownerId: string | null
    failure: string | null
    localSession: boolean
    sessionId: string | null
    toolServersOff: string[]
  }>(
    tx,
    `select agent_turn_message_id as "promptId", agent_turn_prompter_id as "prompterId", owner_user_id as "ownerId",
       agent_turn_failure as failure, local_session as "localSession", tool_servers_off as "toolServersOff",
       (select agent_conversation_id from runtimes
        where runtimes.workspace_id = chats.workspace_id and runtimes.chat_id = chats.id) as "sessionId"
     from chats where workspace_id = $1 and id = $2`,
    [workspaceId, chatId],
  )

export const setChatTurnFailure = (
  tx: Transaction,
  workspaceId: string,
  chatId: string,
  promptId: string,
  failure: string,
) =>
  onServer(
    tx,
    'update chats set agent_turn_failure = $4 where workspace_id = $1 and id = $2 and agent_turn_message_id = $3',
    [workspaceId, chatId, promptId, failure],
  )

export const runtimeChatOfLlmTokenHash = async (tx: Transaction, workspaceId: string, hostId: string, hash: string) =>
  (
    await firstOnServer<{ chatId: string }>(
      tx,
      `select chat_id as "chatId" from runtimes where workspace_id = $1 and host_id = $2 and llm_token_hash = $3
         and exists(select 1 from workspaces where workspaces.workspace_id = $1 and workspaces.deleted_at is null
           and workspaces.suspended_at is null)`,
      [workspaceId, hostId, hash],
    )
  )?.chatId

const answeringReply = (prompt: string) =>
  `select 1 from messages reply where reply.workspace_id = ${prompt}.workspace_id and reply.reply_to_id = ${prompt}.id
     and not (reply.kind = 'notice' and reply.body = any($3::text[]))`

export const pendingPrompts = async (
  tx: Transaction,
  workspaceId: string,
  chatId: string,
  waitingNoticeBodies: readonly string[],
) =>
  (
    await onServer<{ id: string }>(
      tx,
      `select prompt.id from messages prompt join chats on chats.workspace_id = prompt.workspace_id and chats.id = prompt.chat_id
       where prompt.workspace_id = $1 and prompt.chat_id = $2 and prompt.kind = 'member' and prompt.reply_to_id is null
         and prompt.deleted_at is null and prompt.id is distinct from chats.agent_turn_message_id
         and prompt.seq > coalesce((select answered.seq from messages answered
           where answered.workspace_id = $1 and answered.chat_id = $2 and answered.kind = 'member'
             and answered.reply_to_id is null and exists (${answeringReply('answered')})
           order by answered.seq desc limit 1), 0)
         and not exists (${answeringReply('prompt')})
       order by prompt.seq`,
      [workspaceId, chatId, waitingNoticeBodies],
    )
  ).map((prompt) => prompt.id)

export const activeAgentTurns = (tx: Transaction, workspaceId: string) =>
  onServer<{ chatId: string; promptId: string; lastEventAt: number }>(
    tx,
    `select id as "chatId", agent_turn_message_id as "promptId",
       (select extract(epoch from created_at) * 1000 from events
        where events.workspace_id = chats.workspace_id and events.chat_id = chats.id order by seq desc limit 1)::float8
         as "lastEventAt"
     from chats where workspace_id = $1 and agent_turn_message_id is not null`,
    [workspaceId],
  )

export const setRuntimesHostOnline = (tx: Transaction, workspaceId: string, hostId: string, isOnline: boolean) =>
  onServer(tx, 'update runtimes set host_online = $3 where workspace_id = $1 and host_id = $2 and host_online <> $3', [
    workspaceId,
    hostId,
    isOnline,
  ])

export const isChatEventStored = async (tx: Transaction, workspaceId: string, eventId: string) =>
  (await onServer(tx, 'select 1 from events where workspace_id = $1 and id = $2', [workspaceId, eventId])).length > 0

export const isSessionStartPending = async (tx: Transaction, workspaceId: string, chatId: string) =>
  (
    await onServer(
      tx,
      `select 1 from jobs where workspace_id = $1 and type = 'agent.start-session' and payload->>'chatId' = $2
       and state in ('queued', 'running') limit 1`,
      [workspaceId, chatId],
    )
  ).length > 0

export const lastAgentEvent = (tx: Transaction, workspaceId: string, chatId: string) =>
  firstOnServer<{
    id: string
    seq: number | null
    timestamp: string
    replyToId: string | null
    sessionUpdate: string | null
  }>(
    tx,
    `select id, (payload->'event'->>'seq')::int as seq, payload->'event'->>'timestamp' as timestamp,
       payload->>'replyToId' as "replyToId", payload->'event'->'update'->>'sessionUpdate' as "sessionUpdate" from events
     where workspace_id = $1 and chat_id = $2 and type = 'agent.event' order by events.seq desc limit 1`,
    [workspaceId, chatId],
  )

export const lastConversationEvent = (tx: Transaction, workspaceId: string, chatId: string, conversationId: string) =>
  firstOnServer<{ id: string; seq: number | null; timestamp: string }>(
    tx,
    `select id, (payload->'event'->>'seq')::int as seq, payload->'event'->>'timestamp' as timestamp from events
     where workspace_id = $1 and chat_id = $2 and type = 'agent.event' and starts_with(id, $3 || ':')
     order by events.seq desc limit 1`,
    [workspaceId, chatId, conversationId],
  )

export const lastSessionId = async (tx: Transaction, workspaceId: string, chatId: string) =>
  (
    await firstOnServer<{ sessionId: string | null }>(
      tx,
      `select payload->'event'->'update'->>'sessionId' as "sessionId" from events
       where workspace_id = $1 and chat_id = $2 and type = 'agent.event'
       and payload->'event'->'update'->>'sessionUpdate' = 'session_started' and payload->'delegation' is null
       order by seq desc limit 1`,
      [workspaceId, chatId],
    )
  )?.sessionId ?? undefined

export const chatEventsOf = async (tx: Transaction, workspaceId: string, chatId: string) =>
  (
    await onServer<{
      workspaceId: string
      chatId: string
      id: string
      seq: number
      type: string
      actor: string | null
      actorKind: string | null
      onBehalfOf: string | null
      payload: unknown
      createdAtMilliseconds: string
    }>(
      tx,
      `select workspace_id as "workspaceId", chat_id as "chatId", id, seq, type, actor, actor_kind as "actorKind",
         on_behalf_of as "onBehalfOf", payload,
         extract(epoch from created_at) * 1000 as "createdAtMilliseconds"
       from events where workspace_id = $1 and chat_id = $2 order by seq`,
      [workspaceId, chatId],
    )
  ).map(({ createdAtMilliseconds, actor, actorKind, onBehalfOf, ...event }) => ({
    ...event,
    actor: actorOf({ kind: actorKind, id: actor, onBehalfOf }),
    createdAt: new Date(Number(createdAtMilliseconds)),
  }))

export const openTaskStepsOf = <Step>(tx: Transaction, workspaceId: string, promptId: string) =>
  onServer<{ id: string; step: Step }>(
    tx,
    `select id, step from messages where workspace_id = $1 and reply_to_id = $2 and step->>'type' = 'tool'
       and step->>'name' = 'Task' and step->'result' = 'null'::jsonb order by seq`,
    [workspaceId, promptId],
  )

export const lastAdapterModelsOf = (tx: Transaction, workspaceId: string, chatId: string) =>
  firstOnServer<{
    isThisChat: boolean
    currentModelId: string | null
    availableModels: { model_id: string; name: string }[]
    currentEffort: string | null
    availableEfforts: { id: string; name: string }[] | null
  }>(
    tx,
    `select events.chat_id = $2 as "isThisChat",
       coalesce(payload->'event'->'value'->>'acp_current_model_id', found.option->>'currentValue') as "currentModelId",
       coalesce(payload->'event'->'value'->'acp_available_models',
         (select jsonb_agg(jsonb_build_object('model_id', choice->>'value', 'name', choice->>'name'))
          from jsonb_array_elements(found.option->'options') choice)) as "availableModels",
       effort.option->>'currentValue' as "currentEffort",
       (select jsonb_agg(jsonb_build_object('id', choice->>'value', 'name', choice->>'name'))
        from jsonb_array_elements(effort.option->'options') choice) as "availableEfforts"
     from chats this join chats seen on seen.workspace_id = this.workspace_id and seen.owner_user_id = this.owner_user_id
       and seen.harness = this.harness and seen.local_session
     join events on events.workspace_id = seen.workspace_id and events.chat_id = seen.id
     cross join lateral (select jsonb_path_query_first(payload->'event',
       '$.update.configOptions[*] ? (@.category == "model")') as option) found
     cross join lateral (select jsonb_path_query_first(payload->'event',
       '$.update.configOptions[*] ? (@.category == "thought_level")') as option) effort
     where this.workspace_id = $1 and this.id = $2 and this.local_session and events.type = 'agent.event'
       and ((payload->'event'->>'key' = 'agent_state'
           and jsonb_typeof(payload->'event'->'value'->'acp_available_models') = 'array')
         or (payload->'event'->'update'->>'sessionUpdate' in ('session_started', 'config_option_update')
           and jsonb_typeof(found.option->'options') = 'array'))
     order by events.chat_id = $2 desc, events.created_at desc, events.seq desc limit 1`,
    [workspaceId, chatId],
  )

export const isWorkspaceHostOnline = async (tx: Transaction, workspaceId: string) =>
  (
    await firstOnServer<{ online: boolean }>(
      tx,
      `select exists (select from runtime_hosts where workspace_id = $1 and owner_id is null and removed_at is null
         and status = 'online' and protocol_version >= ${minimumHostProtocol}) as online`,
      [workspaceId],
    )
  )?.online ?? false

export const finishedToolCallEventOf = async (tx: Transaction, workspaceId: string, chatId: string, stepId: string) =>
  (
    await firstOnServer<{ event: Record<string, unknown> }>(
      tx,
      `select payload->'event' as event from events
       where workspace_id = $1 and chat_id = $2 and type = 'agent.event'
       and split_part(payload->'event'->>'id', ':', 1) = split_part($3, ':', 1)
       and payload->'event'->'update'->>'toolCallId' = substr($3, strpos($3, ':') + 1)
       and payload->'event'->'update'->>'status' in ('completed', 'failed')
       and created_at >= coalesce(history_kept_since($1), '-infinity')
       order by seq desc limit 1`,
      [workspaceId, chatId, stepId],
    )
  )?.event

type ChatEvent = {
  workspaceId: string
  chatId: string
  type: string
  actor: Actor
  payload: object
  createdAt: Date
  id?: string
}

export const appendChatEvent = async (tx: ServerTransaction, { workspaceId, chatId, ...event }: ChatEvent) => {
  const query = async (statement: string, parameters: unknown[]) => [
    ...(await tx.dbTransaction.query(statement, parameters)),
  ]
  const [lockedChat] = await query(
    'select last_expired_seq as "lastExpiredSeq" from chats where workspace_id = $1 and id = $2 for update',
    [workspaceId, chatId],
  )
  if (!lockedChat) throw new Error(`Chat ${chatId} was not found`)
  const actor = storedActorOf(event.actor)
  const [appended] = await query(
    `insert into events (workspace_id, chat_id, id, seq, type, actor_kind, actor, on_behalf_of, payload, created_at)
     select $1, $2, $3::text, greatest(coalesce(max(seq), 0), $10::int) + 1, $4::text, $5::text, $6::text, $7::text, $8::jsonb, $9::timestamptz
     from events where workspace_id = $1 and chat_id = $2
     returning seq`,
    [
      workspaceId,
      chatId,
      event.id ?? crypto.randomUUID(),
      event.type,
      actor.kind,
      actor.id,
      actor.onBehalfOf,
      JSON.stringify(event.payload),
      event.createdAt.toISOString(),
      (lockedChat as { lastExpiredSeq: number }).lastExpiredSeq,
    ],
  )
  return Number((appended as { seq: number }).seq)
}

export const chatRoutingOf = (tx: Transaction, workspaceId: string, chatId: string) =>
  firstOnServer<{
    mode: string | null
    ownerId: string | null
    model: string | null
    reasoningEffort: string | null
    agentModel: string | null
    agentReasoningEffort: string | null
    subagentPolicy: string
    harness: HarnessId | null
  }>(
    tx,
    `select mode, owner_user_id as "ownerId", model, reasoning_effort as "reasoningEffort",
       agent_model as "agentModel", agent_reasoning_effort as "agentReasoningEffort", subagent_policy as "subagentPolicy", harness
     from chats where workspace_id = $1 and id = $2`,
    [workspaceId, chatId],
  )

export const setChatAgentModel = (
  tx: Transaction,
  workspaceId: string,
  chatId: string,
  model: string | null,
  reasoningEffort: string | null,
) =>
  onServer(tx, 'update chats set agent_model = $3, agent_reasoning_effort = $4 where workspace_id = $1 and id = $2', [
    workspaceId,
    chatId,
    model,
    reasoningEffort,
  ])

const insertServerOnlyRow = (tx: Transaction, table: string, row: Record<string, unknown>) =>
  onServer(tx, `insert into ${table} select * from jsonb_populate_record(null::${table}, $1::jsonb)`, [
    JSON.stringify(
      Object.fromEntries(
        Object.entries({ id: crypto.randomUUID(), createdAt: new Date(), ...row }).map(([name, value]) => [
          name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
          value,
        ]),
      ),
    ),
  ])

export const insertRoutingDecision = (tx: Transaction, decision: Record<string, unknown>) =>
  insertServerOnlyRow(tx, 'routing_decisions', decision)

export const insertDelegation = (tx: Transaction, delegation: Record<string, unknown>) =>
  insertServerOnlyRow(tx, 'delegations', delegation)

export const insertToolCall = (tx: Transaction, call: Record<string, unknown>) =>
  insertServerOnlyRow(tx, 'tool_calls', call)

export const setDelegationFields = (
  tx: Transaction,
  workspaceId: string,
  id: string,
  fields: { conversationId?: string; status?: string },
) =>
  onServer(
    tx,
    `update delegations set conversation_id = coalesce($3, conversation_id), status = coalesce($4, status),
       finished_at = case when $4::text is null then finished_at else now() end
     where workspace_id = $1 and id = $2 and status = 'running'`,
    [workspaceId, id, fields.conversationId ?? null, fields.status ?? null],
  )

export const stopRunningDelegations = async (tx: Transaction, workspaceId: string, chatId: string, promptId: string) =>
  (
    await onServer<{ conversationId: string | null }>(
      tx,
      `update delegations set status = 'stopped', finished_at = now()
       where workspace_id = $1 and chat_id = $2 and prompt_id = $3 and status = 'running'
       returning conversation_id as "conversationId"`,
      [workspaceId, chatId, promptId],
    )
  ).flatMap((row) => row.conversationId ?? [])

export const isJobPending = async (
  tx: Transaction,
  workspaceId: string,
  type: string,
  payload: Record<string, string>,
) =>
  (await firstOnServer(
    tx,
    `select 1 from jobs where workspace_id = $1 and type = $2 and state in ('queued', 'running') and payload @> $3::jsonb`,
    [workspaceId, type, JSON.stringify(payload)],
  )) !== undefined

export const runningDelegationsIn = (tx: Transaction, workspaceId: string) =>
  onServer<{ id: string; chatId: string; conversationId: string | null }>(
    tx,
    `select id, chat_id as "chatId", conversation_id as "conversationId" from delegations
     where workspace_id = $1 and status = 'running'`,
    [workspaceId],
  )

export const runningDelegationOfTokenHash = (tx: Transaction, workspaceId: string, hostId: string, hash: string) =>
  firstOnServer<{ chatId: string; id: string; promptId: string }>(
    tx,
    `select delegations.chat_id as "chatId", delegations.id, delegations.prompt_id as "promptId" from delegations join runtimes
       on runtimes.workspace_id = delegations.workspace_id and runtimes.chat_id = delegations.chat_id
     where delegations.workspace_id = $1 and runtimes.host_id = $2 and delegations.token_hash = $3
       and delegations.status = 'running'
       and exists(select 1 from workspaces where workspaces.workspace_id = $1 and workspaces.deleted_at is null
         and workspaces.suspended_at is null)`,
    [workspaceId, hostId, hash],
  )

type StoredAttachment = { id: string; name: string; mediaType: string; size: number }
const attachmentColumns = 'id, name, media_type as "mediaType", size'

export const insertAttachment = (
  tx: Transaction,
  attachment: StoredAttachment & { workspaceId: string; chatId: string; uploaderId: string; content: Uint8Array },
) =>
  onServer(
    tx,
    `insert into message_attachments (workspace_id, chat_id, id, uploader_id, name, media_type, size, content, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8::bytea, now())`,
    [
      attachment.workspaceId,
      attachment.chatId,
      attachment.id,
      attachment.uploaderId,
      attachment.name,
      attachment.mediaType,
      attachment.size,
      attachment.content,
    ],
  )

const pendingAttachmentLifetime = "interval '1 day'"

export const storedAttachmentBytesOf = async (tx: Transaction, workspaceId: string, uploaderId: string) => {
  await onServer(tx, `select pg_advisory_xact_lock(hashtextextended('message_attachments:' || $1, 0))`, [workspaceId])
  const [stored] = await onServer<{ pendingOfMember: number; inWorkspace: number }>(
    tx,
    `select
       coalesce(sum(size) filter (where uploader_id = $2 and message_id is null
         and created_at > now() - ${pendingAttachmentLifetime}), 0)::bigint::float8 as "pendingOfMember",
       coalesce(sum(size), 0)::bigint::float8 as "inWorkspace"
     from message_attachments where workspace_id = $1`,
    [workspaceId, uploaderId],
  )
  return stored ?? { pendingOfMember: 0, inWorkspace: 0 }
}

export const deleteAbandonedAttachments = (tx: Transaction, workspaceId: string) =>
  onServer(
    tx,
    `delete from message_attachments where workspace_id = $1 and message_id is null
       and created_at < now() - ${pendingAttachmentLifetime}`,
    [workspaceId],
  )

export const lockPendingAttachments = (
  tx: Transaction,
  { workspaceId, chatId, uploaderId, ids }: { workspaceId: string; chatId: string; uploaderId: string; ids: string[] },
) =>
  onServer<StoredAttachment>(
    tx,
    `select ${attachmentColumns} from message_attachments
     where workspace_id = $1 and chat_id = $2 and uploader_id = $3 and message_id is null and id = any($4::text[])
     order by array_position($4::text[], id) for update`,
    [workspaceId, chatId, uploaderId, ids],
  )

export const linkAttachments = (tx: Transaction, workspaceId: string, messageId: string, ids: string[]) =>
  onServer(
    tx,
    'update message_attachments set message_id = $2 where workspace_id = $1 and id = any($3::text[]) and message_id is null',
    [workspaceId, messageId, ids],
  )

export const keepDeletedMessageText = (
  tx: Transaction,
  deleted: { workspaceId: string; chatId: string; messageId: string; body: string; deletedBy: string; deletedAt: Date },
) =>
  onServer(
    tx,
    `insert into deleted_message_texts (workspace_id, chat_id, message_id, body, deleted_by, deleted_at)
     values ($1, $2, $3, $4, $5, $6::timestamptz)`,
    [
      deleted.workspaceId,
      deleted.chatId,
      deleted.messageId,
      deleted.body,
      deleted.deletedBy,
      deleted.deletedAt.toISOString(),
    ],
  )

export const redactDeletedMessageEvents = async (
  tx: Transaction,
  deleted: { workspaceId: string; chatId: string; messageId: string },
) => {
  await onServer(tx, `select set_config('spyria.redacting_message', $1, true)`, [
    `${deleted.workspaceId}/${deleted.messageId}`,
  ])
  await onServer(
    tx,
    `update events set payload = (payload - 'attachments') || '{"body": "", "redacted": true}'::jsonb
     where workspace_id = $1 and chat_id = $2
       and ((type in ('message.posted', 'message.replied') and id = $3)
         or (type = 'message.edited' and payload->>'messageId' = $3))`,
    [deleted.workspaceId, deleted.chatId, deleted.messageId],
  )
  await onServer(tx, `select set_config('spyria.redacting_message', '', true)`, [])
}

export const deleteMessageAttachments = (tx: Transaction, workspaceId: string, messageId: string) =>
  onServer(tx, 'delete from message_attachments where workspace_id = $1 and message_id = $2', [workspaceId, messageId])

export const copySentAttachments = (
  tx: Transaction,
  {
    workspaceId,
    sourceChatId,
    chatId,
    messageId,
    uploaderId,
    copies,
  }: {
    workspaceId: string
    sourceChatId: string
    chatId: string
    messageId: string
    uploaderId: string
    copies: { id: string; sourceId: string }[]
  },
) =>
  onServer(
    tx,
    `insert into message_attachments (workspace_id, chat_id, id, uploader_id, message_id, name, media_type, size, content, created_at)
     select source.workspace_id, $3, copy.id, $4, $5, source.name, source.media_type, source.size, source.content, now()
     from unnest($6::text[], $7::text[]) as copy(id, source_id)
     join message_attachments source on source.workspace_id = $1 and source.chat_id = $2 and source.id = copy.source_id
       and source.message_id is not null`,
    [
      workspaceId,
      sourceChatId,
      chatId,
      uploaderId,
      messageId,
      copies.map(({ id }) => id),
      copies.map(({ sourceId }) => sourceId),
    ],
  )

export const sentAttachmentOf = (tx: Transaction, workspaceId: string, chatId: string, id: string) =>
  firstOnServer<StoredAttachment & { content: Uint8Array<ArrayBuffer> }>(
    tx,
    `select ${attachmentColumns}, content from message_attachments
     where workspace_id = $1 and chat_id = $2 and id = $3 and message_id in (
       select id from messages where workspace_id = $1 and not hidden)`,
    [workspaceId, chatId, id],
  )

export const workspaceTablesInPurgeOrder = [
  'thread_read_markers',
  'read_markers',
  'runtime_origins',
  'browser_pages',
  'sources',
  'routing_decisions',
  'delegations',
  'tool_calls',
  'usage_entries',
  'events',
  'message_attachments',
  'deleted_message_texts',
  'messages',
  'runtimes',
  'created_host_periods',
  'warm_runtimes',
  'runtime_hosts',
  'machine_counts',
  'chat_participants',
  'chats',
  'chat_roles',
  'projects',
  'service_identities',
  'budget_alerts',
  'role_budgets',
  'connection_access',
  'tool_approvals',
  'tool_connections',
  'workspace_connections',
  'github_connections',
  'identities',
  'invitations',
  'llm_credentials',
  'member_gateway_keys',
  'member_onboarding',
  'sessions',
  'member_sign_outs',
  'guest_email_codes',
  'memberships',
  'workspace_role_permissions',
  'workspace_roles',
  'audit_settings',
  'github_webhook_deliveries',
  'github_apps',
  'jobs',
  'model_calls',
  'domain_claims',
  'workspace_sso',
  'usage_sync_marks',
  'workspace_events',
  'workspace_onboarding',
  'runtime_usage_reports',
  'seat_purchases',
  'billing_invoices',
  'billing_events',
  'billing_customers',
  'trial_claims',
  'terms_acceptances',
  'workspace_plan_changes',
  'workspace_plans',
  'workspaces',
] as const

export const workspacePurgeJobType = 'workspace.purge'
export const workspaceHaltJobType = 'workspace.halt'
export const workspaceCleanupJobTypes = [
  workspaceHaltJobType,
  'runtime.stop',
  'runtime.remove',
  'runtime.discard',
  'runtime.machine_reconcile',
  'profile.gateway-sync',
  'profile.tool-server-removal',
  'billing.cancel_for_deletion',
] as const
export const jobTypesOfDeletedWorkspaces = [workspacePurgeJobType, ...workspaceCleanupJobTypes]
export const jobTypesOfSuspendedWorkspaces = [...workspaceCleanupJobTypes, 'runtime.create', 'runtime.start']

const chunkedTablesInPurgeOrder = [
  'thread_read_markers',
  'read_markers',
  'runtime_origins',
  'message_attachments',
  'deleted_message_texts',
  'tool_calls',
  'usage_entries',
  'model_calls',
  'events',
  'workspace_events',
  'sources',
  'browser_pages',
  'routing_decisions',
  'delegations',
] as const
const unreferencedMessages = `
  select message.ctid from messages message where message.workspace_id = $1
    and not exists(select 1 from messages other where other.workspace_id = message.workspace_id
      and other.id <> message.id and message.id in (other.reply_to_id, other.thread_root_id, other.quoted_message_id))
  limit $2`

export const scheduleWorkspaceDeletion = (tx: Transaction, workspaceId: string, purgeAt: number) =>
  onServer(
    tx,
    `with deleted as (
       update workspaces set deleted_at = now(), purge_at = to_timestamp($2::double precision / 1000)
       where workspace_id = $1 and deleted_at is null returning workspace_id),
     ended_sessions as (delete from sessions where workspace_id in (select workspace_id from deleted)
       or provider_workspace_id in (select workspace_id from deleted)),
     cancelled_jobs as (
       delete from jobs where workspace_id in (select workspace_id from deleted) and state = 'queued'
         and type <> all($3::text[]))
     select workspace_id from deleted`,
    [workspaceId, purgeAt, workspaceCleanupJobTypes],
  )

export const lockPurge = async (tx: Transaction, workspaceId: string) => {
  const purge = await firstOnServer<{ dueInMilliseconds: number }>(
    tx,
    `select ceil(extract(epoch from purge_at - now()) * 1000)::double precision as "dueInMilliseconds"
     from workspaces where workspace_id = $1 and deleted_at is not null and purge_at is not null for update`,
    [workspaceId],
  )
  return purge && { dueInMilliseconds: Number(purge.dueInMilliseconds) }
}

export const isWorkspaceDeleted = async (tx: Transaction, workspaceId: string) =>
  (
    await firstOnServer<{ isDeleted: boolean }>(
      tx,
      'select deleted_at is not null as "isDeleted" from workspaces where workspace_id = $1',
      [workspaceId],
    )
  )?.isDeleted ?? false

export const suspendWorkspaceRow = async (tx: Transaction, workspaceId: string) =>
  (
    await onServer<{ workspaceId: string }>(
      tx,
      `with suspended as (
         update workspaces set suspended_at = now()
         where workspace_id = $1 and suspended_at is null and deleted_at is null returning workspace_id),
       ended_sessions as (delete from sessions where workspace_id in (select workspace_id from suspended))
       select workspace_id as "workspaceId" from suspended`,
      [workspaceId],
    )
  ).length > 0

export const resumeWorkspaceRow = async (tx: Transaction, workspaceId: string) =>
  (
    await onServer<{ workspaceId: string }>(
      tx,
      `update workspaces set suspended_at = null
       where workspace_id = $1 and suspended_at is not null and deleted_at is null
       returning workspace_id as "workspaceId"`,
      [workspaceId],
    )
  ).length > 0

export const isWorkspaceSuspended = async (tx: Transaction, workspaceId: string) =>
  (
    await firstOnServer<{ isSuspended: boolean }>(
      tx,
      'select suspended_at is not null as "isSuspended" from workspaces where workspace_id = $1 for share',
      [workspaceId],
    )
  )?.isSuspended ?? false

export const workspacePurgeTargetsOf = async (tx: Transaction, workspaceId: string) => ({
  memberIds: (
    await onServer<{ id: string }>(tx, 'select user_id as id from memberships where workspace_id = $1', [workspaceId])
  ).map(({ id }) => id),
  runtimeChatIds: (
    await onServer<{ id: string }>(tx, `select id from chats where workspace_id = $1 and type = 'runtime'`, [
      workspaceId,
    ])
  ).map(({ id }) => id),
})

export const workspaceCleanupOf = async (tx: Transaction, workspaceId: string) => {
  const jobs = await onServer<{ type: string; state: string; count: number }>(
    tx,
    `select type, state, count(*)::int as count from jobs
     where workspace_id = $1 and type = any($2::text[]) and state in ('queued', 'running', 'failed')
     group by type, state order by type, state`,
    [workspaceId, workspaceCleanupJobTypes],
  )
  return {
    isPending: jobs.some(({ state }) => state !== 'failed'),
    failed: jobs.filter(({ state }) => state === 'failed').map(({ type, count }) => ({ type, count })),
  }
}

export const requeueFailedCleanup = async (tx: Transaction, workspaceId: string, delayMilliseconds: number) => {
  await onServer(
    tx,
    `with matched as (
       select id, serial_key is not null and (
         exists(select 1 from jobs as queued
           where queued.workspace_id = jobs.workspace_id and queued.serial_key = jobs.serial_key and queued.state = 'queued')
         or row_number() over (partition by serial_key order by finished_at desc nulls last, id) > 1
       ) as is_superseded
       from jobs where workspace_id = $1 and type = any($2::text[]) and state = 'failed'),
     superseded as (
       delete from jobs using matched
       where jobs.workspace_id = $1 and jobs.id = matched.id and matched.is_superseded)
     update jobs set state = 'queued', attempts = 0, finished_at = null,
       run_at = now() + make_interval(secs => $3::double precision / 1000)
     from matched where jobs.workspace_id = $1 and jobs.id = matched.id and not matched.is_superseded`,
    [workspaceId, workspaceCleanupJobTypes, delayMilliseconds],
  )
}

const purgingWorkspace = (tx: Transaction, workspaceId: string) =>
  onServer(tx, `select set_config('spyria.purging_workspace', $1, true)`, [workspaceId])

export const purgeWorkspaceChunk = async (tx: Transaction, workspaceId: string, chunkSize: number) => {
  await purgingWorkspace(tx, workspaceId)
  for (const table of chunkedTablesInPurgeOrder) {
    const deleted = await onServer(
      tx,
      `delete from ${table} where ctid in (select ctid from ${table} where workspace_id = $1 limit $2) returning 1`,
      [workspaceId, chunkSize],
    )
    if (deleted.length > 0) return deleted.length
  }
  return (
    await onServer(tx, `delete from messages where ctid in (${unreferencedMessages}) returning 1`, [
      workspaceId,
      chunkSize,
    ])
  ).length
}

export const purgeWorkspaceRows = async (tx: Transaction, workspaceId: string) => {
  const userIds = (
    await onServer<{ id: string }>(
      tx,
      `select user_id as id from memberships where workspace_id = $1
       union select created_by from workspaces where workspace_id = $1`,
      [workspaceId],
    )
  ).map(({ id }) => id)
  await purgingWorkspace(tx, workspaceId)
  await onServer(
    tx,
    `insert into operator_log (action, target_workspace_id, target_workspace_name)
     select 'erased', workspace_id, name from workspaces where workspace_id = $1`,
    [workspaceId],
  )
  for (const table of workspaceTablesInPurgeOrder)
    await onServer(tx, `delete from ${table} where workspace_id = $1`, [workspaceId])
  await onServer(
    tx,
    `delete from users where id = any($1::text[])
       and not exists(select 1 from memberships where memberships.user_id = users.id)
       and not exists(select 1 from workspaces where workspaces.created_by = users.id)
       and not exists(select 1 from account_identities where account_identities.user_id = users.id)
       and team_trial_claimed_at is null`,
    [userIds],
  )
}

export const modelCallCostSince = async (tx: Transaction, workspaceId: string, chatId: string, since: number) =>
  Number(
    (
      await firstOnServer<{ costMicros: string | null }>(
        tx,
        `select sum(cost_micros)::text as "costMicros" from model_calls
         where workspace_id = $1 and chat_id = $2 and called_at >= to_timestamp($3::double precision / 1000)`,
        [workspaceId, chatId, since],
      )
    )?.costMicros ?? 0,
  )
