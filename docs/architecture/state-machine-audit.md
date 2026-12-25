# State machine audit

Every lifecycle in Spyria, explicit (a state column with a transition table) or implicit (timestamps, booleans or a JSON step that together act as a state), with its states, invariants and transitions. The second half lists the invalid states and transitions the code can reach, with evidence, ranked by impact and grouped into issues, and says which are fixed.

Paths are relative to the repository root; `runtime/` stands for `packages/runtime/src/`, `conversation/` for `packages/conversation/src/`, `billing/` for `packages/billing/src/`, `server/` for `apps/server/src/`. Function names are given rather than line numbers so the page survives edits.

## How state changes in general

- **Isolation**: every transaction runs at Postgres's default, read committed. A guard is only as good as the row lock or compare-and-set under it.
- **Jobs run at least once**: a job is retried up to 5 times; a job whose worker died is reclaimed after its 5-minute lease; a running job keeps extending its lease for as long as it runs, and logs `job.running_long` after 30 minutes (`server/job-worker.ts`). Handlers that are not transactional commit their effects before the job is marked done, so a crash in between runs them again. Every handler must therefore be idempotent, and every write that depends on an earlier read must recheck that read under a lock.
- **Compare-and-set** in use: runtimes compare `state` and `stateChangedAt` (`runtime/operations/record-if-unchanged.ts`); jobs compare `claimed_at` (the lease) on completion; delegations compare `status = 'running'` in SQL; workspace links and invitations compare their open condition in the `update … where` clause.

## 1. Job queue (`jobs`)

States: `queued`, `running`, `done`, `failed`.

Invariants:
- At most one `queued` job per workspace and serial key (`jobs_one_queued_per_serial_key`), and per workspace and type for `*.sweep`, `usage.sync` and `history.retention` (`jobs_one_queued_sweep`).
- At most one `running` job per serial key: the claim skips a serial key with a running job.
- While a job runs, `run_at` is its lease expiry and `claimed_at` its lease token.

| From | To | Trigger | Guard |
|---|---|---|---|
| none | queued | `enqueueJob` | `on conflict do nothing`; with `bringsQueuedForward`, the queued job is brought forward with the new payload and its attempts reset |
| queued | running | claim | due, type handled, no running job with its serial key, workspace neither deleted nor suspended (unless the type runs there), `for update skip locked` |
| running (lease lapsed) | running | reclaim | same claim, `attempts + 1` |
| running (lease lapsed) | failed | `failAbandonedJobs` | last attempt; the handler's last-attempt code does **not** run |
| running | done | handler returns | compare-and-set on the lease |
| running | queued | handler returns `retryInMilliseconds` | compare-and-set; attempts unchanged |
| running | queued / failed / done | handler throws | done when a newer job with its serial key is queued (superseded); failed on the last attempt or for a one-queued type already queued; otherwise retried with backoff |
| failed | queued / deleted | `jobs:retry` | superseded jobs are deleted, the others requeued |

## 2. Workspace lifecycle (`workspaces.deleted_at`, `purge_at`, `suspended_at`)

States: active, suspended, closed (deleted, purge pending), closed and suspended, purging (`purge_at <= now`), erased (row gone).

Invariants: `purge_at` is set exactly when `deleted_at` is; a closed workspace accepts no session; only cleanup jobs run in a closed workspace; the purge holds `for update` on the workspace row, which also blocks foreign-key inserts.

| From | To | Trigger | Guard |
|---|---|---|---|
| active, suspended | closed | admin `deleteWorkspace`, operator close | update `where deleted_at is null`; ends sessions, cancels queued non-cleanup jobs, enqueues the halt (after a lease) and the purge `release` stage at `purge_at` |
| active | suspended | operator suspend | `for no key update`, update `where suspended_at is null and deleted_at is null` |
| suspended | active | operator resume | `deleted_at is null`; sweeps enqueued again |
| closed | active or suspended | `workspace:restore` | `purge_at > now()`; deletes the purge jobs |
| closed | purging | time, `workspace:purge`, operator remove | `purge_at` moved, queued purge and halt jobs re-timed |
| purging | erased | purge job: `release`, then `delete` chunks, then the last delete | `lockPurge` (`for update`), cleanup jobs finished |

**Workspace links** (`workspace_links`): pending → used or revoked (exclusive, enforced by `workspace_links_used_or_revoked`); expired is derived from `expires_at`. Spending and revoking are atomic updates on the open condition. **Invitations**: open → accepted or revoked; expired is derived. Accepting locks the open invitations `for update` and rechecks.

## 3. Runtime (`runtimes`)

States: `creating`, `starting`, `installing`, `running`, `stopping`, `stopped`, `removing`, `removed`, `failed`. The table is `nextStates` in `runtime/domain/runtime.ts`, enforced by `transitioned`.

Invariants:
- One runtime per chat (unique `workspace_id, chat_id`); placement locks the chat first.
- `failure` is set only in `failed` (`transitioned` clears it).
- `host_id` is null only for `failed` with `no_host`, `no_capacity`, `no_image` or `host_out_of_date`.
- `host_online` mirrors the host's status, written in bulk on hello and offline.
- `state_changed_at` is the compare-and-set token of every job that acts after calling the host.

| From | To | Trigger | Guard |
|---|---|---|---|
| none | creating (+ create job) / failed (no placement) / running (claimed warm runtime) | `ensureRuntimeRunning` | chat lock; warm row `skip locked` |
| stopped | starting (+ start job) | ensure | lock, host online |
| creating, starting | installing | bring-up, harness missing | compare-and-set |
| creating, starting, installing | running | bring-up | compare-and-set |
| creating, starting, installing | failed (`create_failed`, `start_failed`, `install_failed: …`, `outdated`) or stopped / failed `no_host` (host gone) | bring-up, last attempt or a refusal | compare-and-set; `failedBringUpOf` |
| running | stopping (+ stop job) | user stop, halt, pause, idle sweep | lock |
| starting, installing | stopped | pause (suspension) | lock |
| stopping | stopped | stop job | compare-and-set |
| any removable | removing (+ remove job) or removed (no host, or `lost`) | archive, halt, 7-day idle sweep | `removalStepOf` |
| removing | removed / failed `remove_failed` | remove job | compare-and-set |
| running ↔ stopped | reconcile on hello, container-missing frame | compare-and-set |
| bring-up states, stopping, removing | settled as their last attempt | sweep after 6 hours | `skip locked`; the last two only with the host online |
| any but removed | failed `lost` | host or machine removed | host's runtimes locked |

**Warm runtime** (`warm_runtimes`): `creating` → `preparing` → `ready` → claimed (row deleted, runtime born `running`); `creating`/`preparing` → `failed`; any → deleted with a discard job (pool shrink, stale) or without (host offline, retired). Each state has a time limit, so none is stuck.

## 4. Runtime host and created machine (`runtime_hosts`, `created_host_periods`)

**Host status**: `waiting`, `online`, `offline`, `expired`, with `removed_at` beside it.

- A token is set exactly when status is `offline` or `online`. Claim, renew and re-create change token and status in one transaction.
- `waiting → expired` (sweep or a refused claim); `waiting/expired → offline` (claim, token set); `offline/online → online` (hello); `online → offline` (socket released with no other connection, or missed heartbeats); `→ waiting` with the token cleared (renew, machine re-create).

**Machine**: actual `creating`, `starting`, `running`, `stopping`, `stopped`, `failed` × desired `running`, `stopped`, `restarted`, `absent`. `nextMachineStep` (`runtime/domain/created-host.ts`) maps desired state and cloud power to one step: create, start, stop, remove, restarted, wait or settle.

Invariants:
- `removed_at` set implies desired `absent`.
- `failed` counts as settled: the sweep never reconciles it again unless desired is `absent`.
- A pending size applies at the next start only.
- One reconcile job runs per host (serial key `created-host/<id>`).
- **Billing**: a host has at most one open `created_host_periods` row (partial unique index). A period opens when the machine settles `running`, and closes when it settles `stopped` or `gone`, restarts, or **fails**. So an open period implies the machine is running, or is on its way to a known state.

| From | To | Trigger | Guard |
|---|---|---|---|
| any | creating / starting / stopping | reconcile step | step recomputed under the row lock |
| creating, starting | running, opening a period | reconcile settle | under lock |
| stopping | stopped, closing the period | reconcile settle | under lock |
| any, machine gone | stopped (removed) or failed + desired stopped (not removed), closing the period | reconcile settle | under lock |
| any | failed, closing the period | last attempt, or 300 passes still changing | under lock |
| failed, stopped | starting, desired running | Start, Try again | not removed, hours left |
| running | desired restarted → running, closing and reopening the period | Restart | no chat running |
| running | desired stopped | idle, host silent for 2 hours while Spyria watched, hours used up, billing halt, workspace closed | rechecked under lock (billing halt and close read without a lock) |
| any | stopping, desired absent, removed | remove host, remove member machine, purge | lock (member machine and purge read without a lock) |

## 5. Billing (`workspace_plans`, `billing_invoices`, `seat_purchases`)

**Plan × subscription**: plan `starter`, `team`, `enterprise` × subscription status `null`, `trialing`, `active`, `past_due`, `canceled`.

Invariants:
- `team` paid through Stripe implies a live status (trialing, active, past due).
- `grace_ends_at` is set exactly when the plan is team and the status is `past_due`.
- `fell_to_starter_at` is set only on starter.
- **A plan the operator set is never tied to an ended subscription.** Setting a plan detaches one that ended; a live one stays attached and keeps billing, as `runtime-hours.integration.test.ts` pins for a move from Team to Enterprise.

| From | To | Trigger | Guard |
|---|---|---|---|
| starter, no live subscription | team + status | webhook | Stripe read back under the plan lock (`receiveBillingEvent`); events deduplicated in the same transaction |
| team (subscription A) | team, another live status | webhook for A | |
| team, live | starter, canceled | webhook for A, grace deadline | `fellToStarter`: guests end, hosts stop, kept hosts removed in 30 days |
| any, live subscription A | unchanged; subscription B canceled with refund | webhook for B | duplicate checkout |
| enterprise | unchanged | webhook | ignored |
| any | any plan; an ended subscription detached, a live one kept | operator plan set | plan row locked first |

**Grace**: no grace → grace (`past_due`, +72 h, a deadline job) → cleared (any other status) or fallen (the deadline job reads Stripe and cancels).

**Seat purchase**: unsent → sent, oldest first; abandoned when the subscription changes; dismissing the notice is independent.

**Usage subscription**: none → open → open and past due → ended unpaid → ended settled; a new one is started only once the ended one is settled.

## 6. Dev loop (quality gates)

A JSON `step` on the `dev_loop` card message, replaced whole by each `message.step_changed` event. States: `working`, `running`, `reviewing`, `waiting_for_ci`, `handing_off`, `done`, `stopped` (the last two final). With `running`, `position` says which pipeline step runs, and `checksRunId` which job polls its commands.

Invariants:
- Only the turn of `lastPromptId` advances the loop.
- Each job relocks the loop under the chat lock and rechecks its state.
- **A job that planned from a step acts only if the step is still exactly that one** (`withPlannedStep`, `isSameStep`).
- **While `checksRunId` is set, only the poll of that run acts on the step** (`isPolledByAnotherJob`).
- A restart clears `checksRunId`.

| From | To | Trigger |
|---|---|---|
| none | working (next run) | `finish_work` in an owner's turn |
| working (next run) | running at position 0 | `after_turn` |
| running | running (head checked, next position, restart at 0) | `run`, `poll_checks` |
| running | working / handing_off / stopped | a failing command, review or CI with fixes left, or none left |
| running | reviewing → running / working / handing_off | review step, then `report_review` and `after_turn` |
| running | waiting_for_ci → running / working / stopped / done | CI step, then the `ci` job polling GitHub |
| running | done | end of the pipeline, or no pull request at the CI step |
| any active | stopped | member message, Stop, gates turned off, time, cost or budget limit |

## 7. Agent turn, delegations, approvals

- **Agent turn** (`chats.agent_turn_message_id`): idle → prompt P (the prompt job, under the chat lock) → idle (turn end, interrupt, release when the runtime is not ready, sweep). A queued prompt by the same author joins the running turn. Retried sends are deduplicated by prompt id in the agent.
- **AgentStatus** (`working`, `waiting`, `error`, `sleeping`, `done`) is derived by a query, never stored.
- **Delegations** (`running`, `finished`, `failed`, `stopped`): running → finished/failed (the sub-conversation ends), stopped (cancel, turn end), failed (sweep, not tracked by this process). Every transition is guarded by `status = 'running'` in SQL, so stopped never becomes finished.
- **Tool approvals**: pending (in memory) → approved, denied, expired or cancelled, decided once. Only the outcome is stored, as an agent event.
- **Messages**: a prompt can be edited or deleted only while it is still queued, only by its author, and never for loop prompts.

## 8. Members, invitations, connections

- **Membership**: none → active(role) → removed → active again (rejoin by invitation). At least one active admin: every change locks the admin rows.
- **Domain claim**: pending(token) → verified (compare-and-set on the token) → deleted.
- **GitHub connection**: connected → expired (refreshed on read, stored with a compare-and-set on the refresh token used) → needs reconnection.
- **Tool connection** (`tool_connections.status`): not connected → connected → needs reconnection, synced from the gateway's sessions.
- **Budget alerts**: none → recorded once per period, threshold and member (deterministic id, `on conflict do nothing`) → cleared when the role's budget changes.
- **Panel browser**: connecting → starting → running → stopped or unavailable → disconnected, remounted per chat and per reconnection.

## Reachable invalid states and transitions

Impact first: data kept against a promise, money, then a user stuck or misled, then noise. "Confirmed" means traced end to end in the code; "plausible" means the path exists but depends on timing or a vendor's behaviour.

### Fixed

**Issue 1. A closed workspace could be kept for good** (data retention, confirmed).
- `purge_at` came from the app's clock (`now + 7 days`). The purge job's `run_at` was the database's transaction start plus the same delay, so it fell due a little *before* `purge_at`, more when the database clock lags.
- An idle worker claims the job at once. `lockDuePurge` answered "not due", and the handler returned and was marked **done**. Nothing enqueued it again.
- `workspace:purge` and the operator's remove only re-time *queued* purge jobs, so they silently did nothing, and `workspace:restore` refuses once `purge_at` has passed.
- Fix: `lockPurge` returns the time left, and a purge job that runs early reschedules itself for then (`packages/workspace/src/operations/purge-workspace.ts`).
- Test: `server/workspace-deletion.integration.test.ts`, "a purge job that runs before its purge time stays queued…".

**Issue 2. An operator's plan granted over an ended subscription could be taken away** (user stuck, confirmed). `saveWorkspacePlan` rewrote `plan` only, so the ended subscription A stayed the workspace's. Any late event about A (a retry, an invoice event) projected A as canceled while the plan read team, so `fellToStarter` fired: guests expelled, hosts stopped, kept hosts deleted in 30 days.
- Fix: the operator's plan set locks the plan row and detaches an ended subscription, so its events no longer match the workspace; a live one stays attached (`billing/operations/set-workspace-plan-by-operator.ts`).
- Tests: `server/operator/operator.integration.test.ts` (ended and live cases).

**Issue 3. A failed machine kept being billed** (money, confirmed).
- A machine that failed to stop (or to start again, or kept "changing" for 300 passes) became `failed` without closing its open period. `failed` counts as settled and the idle stop needs `running`, so nothing closed it: its hours counted forever, past the hours cap, and the next Start reused the old period at the old size.
- `recordFailure` also saved from an unlocked read, so it could write back a stale row over a concurrent change (removal, desired state).
- A start saved `machinePendingSize: null` from the snapshot taken before the cloud calls, erasing a size an admin chose during the start.
- Fix: `recordFailure` locks the host and closes its period (`runtime/operations/reconcile-machine.ts`); `startedAt` keeps a pending size that changed meanwhile (`runtime/domain/created-host.ts`).
- Tests: `server/runtime-hosts/created-hosts.integration.test.ts` ("a machine that fails to stop stops counting its hours…"), `runtime/domain/created-host.test.ts`.

**Issue 4. Runtime bring-up recorded the wrong outcome** (user stuck or misled, confirmed).
- *A machine disconnecting while it installs the harness*: the gateway rejected pending requests with a plain `Error`, which bring-up wrapped as `HarnessInstallFailed`. That skips retries, so the runtime became `failed` with `install_failed: The runtime host disconnected`, a state ensure never leaves by itself, instead of waiting for the host. The same happened to create and start errors on the last attempt.
  - Fix: the gateway rejects with `HostDisconnected`, a `HostNotConnected` (a host update still reports it as refused), and bring-up lets it through as host-gone. A stop or removal cut short this way now stays pending like one whose host is not connected, and finishes when the host returns; before, its last attempt recorded the runtime stopped (or failed) while its container could still run.
  - Tests: `server/runtime-hosts/runtimes.integration.test.ts`, "a machine that disconnects while it installs the harness…" and "a last stop attempt cut short by its host disconnecting…".
- *A stale `host_online` written by bring-up*: the move to `installing` saved the snapshot read when the job started. A hello in between was undone, and the runtime then ran while showing "Host offline", with prompts waiting on it.
  - Fix: the move is built from the locked row (`runtime/operations/bring-up-runtime.ts`). No integration test: the interleaving needs a hello exactly between two calls of the job.
- *A failed removal retried every 5 minutes forever*: a `failed` runtime idle for 7 days was sent to `removing` at every sweep. If the host kept refusing, it went back to `failed` without changing its idle time.
  - Fix: a failed removal is tried again once a day (`idleStepOf`).
  - Test: `runtime/domain/runtime.test.ts`.

**Issue 5. A duplicate quality-gates job could pass a step it never ran** (user misled, plausible: needs a job run twice).
- The `run` job decided from an unlocked read, and its locked recheck compared only `state`, because `running` loops back to itself.
- Two `run` jobs at the pull-request step both published. The second then marked the *current* position, CI, as passed: "Ready for your review… CI passed" without CI.
- A run job that found another run of checks under way kept polling as a shadow, re-running every later step beside the real chain.
- Fix: each commit point of the `run` job acts only if the step is exactly the one it planned from; a `run` job leaves a step whose checks another job polls; a restart clears `checksRunId` (`conversation/operations/advance-dev-loop.ts`, `conversation/domain/dev-loop.ts`).
- Tests: `conversation/domain/dev-loop.test.ts`, and the replay test in `server/dev-loop.integration.test.ts`.

**Issue 6. `jobs:retry` broke on a failed history retention run** (operator, confirmed).
- The unique index treats `history.retention` as one-queued, but `retryFailedJobs` did not. A failed run next to the hourly queued one made the whole requeue statement fail, so `jobs:retry --all` retried nothing anywhere.
- Fix: one list of one-queued types feeds both (`server/job-worker.ts`).
- Test: `server/job-worker.integration.test.ts`.

**Issue 7. A plan or history change could deadlock with the history retention run** (operator and admin see an error, confirmed by CI).
- The operator's plan set and the history setting locked the workspace row `for update`; their change fires the trigger that upserts the queued `history.retention` job (`request_history_run`).
- Meanwhile the retention run inserts its next job: the new row holds that queued slot, and its foreign-key check needs a key-share lock on the workspace row, which `for update` blocks. Each waits for the other, and Postgres aborts one, so the request fails with a 500.
- Fix: both lock the row `for no key update`, which still serializes with close, suspend and the other changes but lets foreign-key checks through (`apps/server/src/operator/instance-workspaces.ts`, `lockHistorySetting`). The purge keeps `for update`, since it must block inserts.
- Test: `server/operator/operator.integration.test.ts`, "the operator’s plan on a workspace that still pays through a live subscription…", which met the deadlock in CI.

**Issue 8. A running created machine whose host was offline was never stopped** (operator cost, confirmed).
- The idle stop needs the host `online`. For an offline host the sweep asked the cloud, and acted only on stopped or missing; a machine still running was left alone.
- A dead host process, a hello that keeps being refused, or a claim whose token never reached the host left the machine running and billed, with only the hours cap as a backstop.
- Fix: a machine still running after its host has been silent for 2 hours, while Spyria has been watching hosts for as long, is wanted stopped, whatever its idle stop (`isOfflineLongEnoughToStop`, `runtime/operations/settle-created-hosts.ts`). A refused hello does not update the host's last heartbeat, so refused and unpaired hosts are covered too. Spyria watches from the last sweep that ran on time: each sweep queues the next with `watchingHostsSince` and its due time, and a sweep more than 15 minutes late, or queued without them, starts watching again (`watchingHostsSinceOf`, `runtime/domain/runtime.ts`). So a crash, a restart, a database outage or a stalled worker never counts as silence. A host process in a crash loop costs at most about 2 hours of machine time.
- Tests: `runtime/domain/created-host.test.ts`, `runtime/domain/runtime.test.ts`, `server/runtime-hosts/created-hosts.integration.test.ts` ("a created host still running whose host has been silent…", "when Spyria could not watch hosts…").

**Issue 9. A job running more than 35 minutes ran twice at once** (confirmed in the worker).
- The lease stopped extending at 30 minutes and the handler was never aborted, so after the next 5-minute lease another worker claimed the job while the first still ran it.
- Fix: the lease is extended for as long as the handler runs; a job past 30 minutes logs `job.running_long` once. A worker that dies still loses its lease after 5 minutes; a hung handler now holds its job until the process restarts.
- Test: `server/job-worker.integration.test.ts`, "a job longer than its lease…", with the warning at 400 ms and the job running 1.2 s.

### Open, ranked

Each needs a decision or a vendor fact before a safe fix.

0. **An operator's plan over a live subscription keeps it billing** (money, confirmed; a decision). Setting Enterprise over a live Team subscription leaves the customer paying for Team, since webhooks are ignored on Enterprise; setting Starter is undone by the next Stripe event, the renewal at the latest. `runtime-hours.integration.test.ts` pins the move to Enterprise with the Team subscription kept open as intended, so refusing it, or cancelling the subscription on the way, is a product decision. Cancelling first in Stripe passes the workspace through Starter (guests ended, hosts stopped).

1. **One refused seat purchase blocks every later one, and the renewal quantity** (money, confirmed; `billing/operations/send-seat-purchases.ts`).
   - Purchases are sent oldest first, and a refusal rolls the job back, so later purchases and `setSeatsAtRenewal` never run. Removed members are still billed at renewal.
   - A likely trigger: the renewal webhook lands before a purchase is sent, and its `proration_date` then falls in the previous period.
   - Needs: how Stripe treats that `proration_date`, then rebase or abandon purchases from an ended period. Stripe's documentation does not say how a `proration_date` before the current period is treated. Invoice previews on a trialing subscription (December 2026) accepted one without an error, but in a trial Stripe ignores `proration_date` and prorates from now whatever the date, so the case of an active period is still unknown; answering it needs a paid subscription in a sandbox.
2. **An invitation outlives its inviter's authority** (security policy, confirmed).
   - Removing or demoting a member revokes nothing, and acceptance never checks that the inviter still may grant the role. A removed admin's invitation still makes someone admin for up to 7 days.
   - Needs: a product decision (revoke on removal, or check at acceptance).
3. **`waiting_for_ci` waits up to the time limit when the pull request's head moves** (a push on GitHub, unreadable checks), then says "Stopped after 240 minutes" without the cause.
4. **Out-of-order GitHub webhooks move check runs and reviews backwards on the card** (only `pull_request` events are ordered). The gates are unaffected because they poll.
5. **A budget alert survives a role change**: the 100% banner stays, and the new role's alerts never fire that period.
6. **Stop does not cancel an external effect already under way**: a push, a pull request or a merge started before Stop still lands after "Stopped".
7. **`after_turn` has no last-attempt fallback, and nothing sweeps active loops**: a loop can stay `working` after its job fails 5 times, or when its prompt never runs (chat archived).
8. **Smaller**:
    - A deleted workspace deleted again enqueues a second halt and purge, and records a second `workspace.deleted` event.
    - A reschedule that meets a newer queued job with its serial key ends failed.
    - Restore writes no operator log entry.
    - A subagent stopped before its conversation id is stored still starts.
    - The delegation sweep fails another process's live subagents during a rolling deploy.
    - A concurrent GitHub token refresh shows "Reconnect GitHub" for a moment.
    - Two invitations to one address at once with billing off give a generic error.
