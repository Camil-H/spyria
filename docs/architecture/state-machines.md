# State machines

Spyria keeps most of its lifecycles in Postgres, some as a `state` or `status` column and others implied by nullable timestamps, a lock column or an in-memory map. This page lists each lifecycle, the states it can be in, what must always hold, and every transition with what triggers it and what guards it. The last part, [Reachable invalid states](#reachable-invalid-states), lists the bad states the code could actually reach. Each one is marked fixed (with its regression test) or open (with its impact and why it is still open).

Keep this page in step with the code. When a change adds a state, a transition or a guard, update its table. When it fixes or finds a reachable bad state, update the last part.

Conventions used below:

- **Guard** is what the code checks before the transition, inside the same transaction unless it says otherwise.
- **Lock** names the row lock that serializes concurrent transitions. Every transaction runs at read committed, Postgres's default, so a statement sees rows committed before it *started*. A statement that waits on a lock does not see rows committed while it waited.
- File paths are relative to the repository root.

## Jobs

`jobs` (`packages/db/src/postgres/tables.ts`), run by `apps/server/src/job-worker.ts`. Every other machine is driven by jobs, so their retry rules matter everywhere.

**States:** `queued`, `running`, `done`, `failed`.

**Invariants**

- `attempts` counts finished attempts; the attempt running is `attempts + 1`, and the last one is the 5th (`maximumJobAttempts`).
- While running, `claimed_at` is the lease's identity and `run_at` its expiry. Every write that finishes a run checks `state = 'running' and claimed_at = <lease>`, so a worker whose lease was taken over cannot record anything.
- At most one queued job per `(workspace, serial_key)`, and at most one queued sweep (`*.sweep`, `usage.sync`) per workspace and type, by partial unique indexes. At most one *running* job per serial key, by the claim query.
- A job that is not transactional may run again after a crash or a failed "done" write, so its handler must be idempotent. A transactional handler commits with its own "done" write.

| From | To | Trigger | Guard |
|---|---|---|---|
| none | queued | `enqueueJob` and the sweep enqueuers | `on conflict do nothing` drops a duplicate serial key or sweep; a created host's reconcile (`bringsQueuedForward`) instead makes the queued one due now with attempts 0 and its own payload, so a new intent starts its own count of passes, except the sweep's retry of an unchanged intent, which is dropped |
| queued | running | `claimNextJob`, taking first the workspaces with the fewest jobs running, then the oldest due job, so one workspace's burst of jobs does not hold back the others | due; handled here; no running job with its serial key; workspace neither deleted nor suspended (cleanup types excepted, and for a suspended one also `runtime.create` and `runtime.start`; a workspace both suspended and deleted follows the deleted rules, so its purge runs); `for update skip locked` |
| running, lease expired | running | `claimNextJob` (re-claim) | due; `attempts + 1`; a new lease fences out the old worker |
| running, lease expired on the last attempt | failed | `failAbandonedJobs` | **the handler does not run**, so a last-attempt cleanup never happens (see [runtimes](#runtimes)) |
| running | running | lease extension every lease/3 | for at most 30 minutes, then the lease (5 minutes) runs out |
| running | done | handler returns | lease matches |
| running | queued, attempts unchanged | handler returns `retryInMilliseconds` | lease matches |
| running | queued / failed / done ("superseded") | handler throws (`recordFailure`) | failed on the last attempt; done when a queued job has the same serial key |
| failed | queued, attempts 0 | `retryFailedJobs`, `requeueFailedCleanup` | operator or the purge |
| queued | deleted | workspace deletion, for every type except the cleanup types; the session sweep for old done jobs | — |

## Runtimes

`runtimes` (`packages/runtime/src/domain/runtime.ts`), one row per runtime chat.

**States:** `creating`, `starting`, `installing`, `running`, `stopping`, `stopped`, `removing`, `removed`, `failed`. `failure` qualifies `failed`: `no_host`, `host_out_of_date`, `no_capacity`, `no_image`, `create_failed`, `start_failed`, `remove_failed`, `lost`, `outdated`, `install_failed: <reason>`. `hostOnline` mirrors the host's connection.

**Invariants**

- `failure` is set only in `failed`; every `transitioned` call sets or clears it.
- Every state except `failed` and `removed` has a host. A failed placement has none.
- `removed` is final. A new placement deletes the row and inserts a new one.
- The allowed moves are `nextStates`, enforced by `transitioned`. A job writes its outcome through `recordIfUnchanged`, which compares `(state, state_changed_at)`, so an outcome that another job overtook is dropped.
- A transient state (`creating`, `starting`, `installing`, `stopping`, `removing`) always has a job that will leave it. If that job is lost, the sweep settles the runtime once its state is 6 hours old, past every attempt any job can make.
- A host never runs more runtimes than its cap. Placement locks the host rows, then counts their runtimes and warm runtimes in a second statement, so the count includes runtimes placed while it waited.

| From | To | Trigger | Guard |
|---|---|---|---|
| none, or a failure to place again | creating, or failed (`no_host`, `host_out_of_date`, `no_capacity`, `no_image`) | `ensureRuntimeRunning` → `placeRuntime` | chat not archived (chat lock); `ensureStepOf` = place; host loads locked |
| none | running | `ensureRuntimeRunning` claims a ready warm runtime | `for update skip locked` on the warm row, deleted in the same transaction |
| stopped | starting | `ensureRuntimeRunning` (queues `runtime.start`) | not waiting on its host |
| creating, starting | installing | `bringUpRuntime` | `recordIfUnchanged` |
| creating, starting, installing | running | `bringUpRuntime` | `recordIfUnchanged` |
| creating, starting, installing | failed, or stopped if it ran and its host is offline | `bringUpRuntime` on its last attempt, an install failure or an outdated agent (`failedBringUpOf`) | `recordIfUnchanged` |
| running | stopping | Stop, member removal (`haltChatRuntime`), sweep after 60 minutes idle on an online host while its chat has no open agent turn | state check under lock |
| stopping | stopped | `stopRuntime`, also on its last attempt (the container may still run) | `recordIfUnchanged`; an offline host keeps the job retrying |
| running ↔ stopped | — | host hello (`reconcileHostRuntimes`), a call that finds the container missing | `reconciledStateOf` |
| any but stopping | removing, or removed when it has no host or its host is gone | archive, halt of a runtime that is starting, sweep after 7 days idle, workspace release | `removalStepOf` (`canTransition`) |
| removing | removed, or failed `remove_failed` on the last attempt | `removeRuntime` | `recordIfUnchanged` |
| any but removed | failed `lost` | host removal (`retireHost`) | host row lock |
| creating, starting, installing for over 6 hours | failed `start_failed`, or what `failedBringUpOf` gives for an offline host | `sweepRuntimes` (`settledAbandonedOf`) | `for update skip locked` |
| stopping, removing for over 6 hours, host online | stopped, or failed `remove_failed` | `sweepRuntimes` | the same lock; while the host is offline, its next hello re-queues the job instead |

## Warm runtimes

`warm_runtimes` (`packages/runtime/src/domain/warm-runtime.ts`): runtimes prepared in advance for a repository's setup script.

**States:** `creating`, `preparing`, `ready`, `failed` (a check constraint). Claiming one turns it into a runtime.

**Invariants:** a warm runtime belongs to one host and counts toward its cap. A warm runtime stuck in `creating` or `preparing` for 60 minutes, `ready` for 24 hours, or `failed` for 1 hour is stale, and the pool fill deletes it, so this machine cannot get stuck.

| From | To | Trigger | Guard |
|---|---|---|---|
| none | creating | `fillWarmPools` | locks the workspace's host loads and every warm row; keeps one slot free per host |
| creating | preparing (queues `runtime.warm_check`) | `warmUpRuntime` | state is `creating` in the transaction |
| creating, preparing | failed | `warmUpRuntime`, `checkWarmRuntime` | none on the write; the row is stale an hour later anyway |
| preparing | ready | `checkWarmRuntime` | state is `preparing` in the transaction |
| ready | deleted, becoming a runtime | claim in `ensureRuntimeRunning` | `skip locked` and delete in one transaction |
| any | deleted, with a discard job | stale, excess, or setting or image changed (`fillWarmPools`); `removeWarmRuntimes` | `lockAll` |
| any | deleted, without a discard job | host offline, host awaiting an update, host removed | the host's next hello discards containers no row knows of; warm rows are read before runtime rows there, so a claim in between is seen |

## Runtime hosts

`runtime_hosts` (`packages/runtime/src/domain/runtime-host.ts`, `apps/server/src/runtime-hosts/gateway.ts`).

**States:** `status` is `waiting`, `online`, `offline` or `expired`; `removed_at` is set once and never cleared. `claim_code_hash` exists only while waiting, `token_hash` only once claimed.

**Invariants**

- A token exists only for `offline` or `online`.
- One machine per member at a time (partial unique index on `owner_id` where not removed).
- `online` means a live connection, except after a server crash until the stale sweep runs (three missed heartbeats).
- In the gateway, hello, heartbeat and offline run one after another per token (`inOrder`). An offline write queued by a closed connection is skipped if a newer connection of the host has registered by the time it runs.

| From | To | Trigger | Guard |
|---|---|---|---|
| none | waiting | `addRuntimeHost`, `addInstallHost` | permission; one machine per member (membership lock and unique index) |
| waiting | expired | the sweep (`expireRuntimeHostClaims`), or a claim after expiry | `claim_expires_at <= now` |
| waiting | offline, with a token | `claimRuntimeHost` | not removed, not used, not expired; row `for update` |
| waiting, expired, or offline (a machine) | waiting, token cleared | `renewClaimCode` | `canRenewClaim` |
| offline, online | online | hello (`recordHostHello`) | token found and row locked, not removed, protocol accepted, personal flag matches |
| online | offline | connection released (`markHostOffline`), unless reconnected; the stale sweep | `takeHostOffline` writes only if online |
| any | `removed_at` set | `removeRuntimeHost`, `removeMemberMachine` (`retireHost`) | not yet removed; may manage it |

### Created hosts

A host Spyria created ([decision 0051](../decisions/0051-hosts-created-by-the-instance.md)) also has `machine_desired_state`, what Spyria wants of its machine, and `machine_state`, what Spyria last saw of it (`packages/runtime/src/domain/created-host.ts`); both are null for every other host. Members, the sweep and the workspace's halt and purge write the desired state, then queue `runtime.machine_reconcile`; they also set `machine_state` only where the page must show the change at once (Start and Try again show starting, a removal stopping, a machine that never paired failed). The job asks the cloud for the host's machine by host (a tag on AWS, the name on Azure and Google Cloud, never a stored machine ID), takes one step towards the desired state (`nextMachineStep`), and, until they match, queues itself again 5 seconds later with its pass count (`pass` in the payload) rather than waiting inside the job, so a slow machine holds no worker. A machine still changing after 300 passes (25 minutes) is failed at once, with no retry. Every step is safe to repeat, so a lost answer or a retried job converges on the same machine, and the job's serial key (`created-host/<host id>`) keeps one job per host queued and runs them one at a time. Only a created host that runs and is wanted running takes new runtimes (`takesNewRuntimes`). A create is keyed by the host and the time it began (`createKeyOf`), so its retries return the same machine and a Try again makes a new one; it resets the host to `waiting` with a renewed claim only when the cloud has no machine for it, so a paired machine keeps its pairing. Connection `status` is otherwise the gateway's.

| Desired | Machine in the cloud | Step | `machine_state` |
|---|---|---|---|
| running | none | create; claim renewed | creating |
| running | stopped, or powered off and still billed (Azure `PowerState/stopped`) | resize to the pending size, start | starting |
| running | running | open a `created_host_periods` row | running |
| stopped | running, or powered off | stop (on Azure, deallocate) | stopping |
| stopped | stopped or none | close the open period | stopped |
| restarted | running, or powered off | stop | stopping |
| restarted | stopped | desired becomes running | |
| absent, or the host removed | any | delete | |
| absent, or the host removed | none | close the open period | removed: stopped; not removed: failed, desired stopped |
| any | changing | wait | |

| Desired from | To | Trigger | Guard |
|---|---|---|---|
| none | running | `createHost` | `runtimes.manage`; machine cloud set; below the limit under the workspace lock; its size has hours left (`requireHoursLeft`) |
| stopped | running | a prompt waking the host (`wakeHostOf`, `wakeAnyCreatedHost`) | not removed, not failed (`isWakeable`); its size has hours left (`hoursUsedUpOf`) |
| any | running, `machine_state` starting | `startCreatedHost` (Start, Try again) | not removed; stopped or failed; refused while a machine that never paired is being deleted, or once its size used up its hours |
| running | stopped | the sweep (`isIdleStopDue`); workspace halt | no chat running, idle time passed |
| running | stopped | the sweep (`isRunningOnUsedUpHours`) | its size used up its hours and the limit on extra hours, or its trial hours, even with a chat running |
| running | stopped | the sweep: the cloud reports the machine stopped (`isOfflineWhileRunning`) | offline over ten minutes |
| running | restarted | `restartCreatedHost` (`canRestartNow`) | running, no chat running |
| running | absent, `machine_state` failed | the sweep (`isRunningUnpaired`) | not paired 20 minutes after it started |
| any | absent, `removed_at` set | `removeRuntimeHost`, workspace release (`retireHost`) | may manage it |

A refused step, on the job's last attempt, sets `failed` with the cloud's reason and leaves the desired state; for a removed host the job fails instead, so a workspace purge waits for it and retries it. The sweep queues the job again for any host whose state has not matched its desired state for ten minutes (`isReconcileDue`), except a failed one wanted running or stopped, which waits for Try again; a machine being deleted is retried until the cloud has deleted it. On a machine the cloud deleted outside Spyria, the next job creates another. One open period per host (partial unique index `created_host_periods_one_open_per_host`); machine hours are the sum of periods within the month.

## Agent turns and prompts

`chats.agent_turn_message_id` (one turn per chat) and each prompt's `picked_up_at` (`packages/conversation/src/operations/agent-turn.ts`, `prompt-agent.ts`). A prompt is *waiting* when it is a live member message after the last answered prompt.

**Invariants**

- At most one turn per chat, serialized by `select … for update` on the chat row.
- A later prompt from the same author, first in line, joins the running turn. A prompt from anyone else waits.
- A turn is started only for a prompt whose author may still post in the chat, has a model key when the chat needs one, and whose chat is not frozen. A prompt that fails these checks is skipped with a notice.
- A frozen chat (a runtime chat whose owner was removed or whose guest access ended) never starts its runtime, neither for a prompt nor from Wake in its workspace panel, which the panel does not offer and the server refuses with `chat_frozen`: its waiting prompts are skipped with "This chat is frozen: its owner left the workspace".

| From | To | Trigger | Guard |
|---|---|---|---|
| waiting | running | `beginAgentTurn`, from the `agent.prompt` job | chat lock free; not frozen; prompt not expired; author may post and has a key |
| waiting | skipped (a notice replies to it) | `beginAgentTurn`; `promptAgent` for a frozen chat | as above |
| running | waiting | `releaseAgentTurn` + `requeue` | runtime not ready, or a job error before the last attempt |
| running | finished or failed | `closeAgentTurn`: the agent's `turn_end`, a refusal, a last-attempt failure, the agent sweep (10 silent minutes; a day while its runtime is only waiting for its offline host, so a question asked before a machine sleeps can be answered after it wakes; the runtime idle stop skips a runtime whose chat has an open turn), a lost `turn_end` | lock equals the prompt |
| running | stopped | Stop (`stopAgent` queues `agent.interrupt`), member removal (`interruptOwnedTurns`) | lock equals the prompt |
| finished, stopped | next prompt queued | `finishAgentTurn` → `requestNextPrompt` | — |

## Tool approvals and agent questions

Approvals live in memory (`packages/conversation/src/operations/pending-approvals.ts`, one server process per [decision 0017](../decisions/0017-one-compose-file-one-origin.md)). Steps record them in the chat.

**States:** pending, approved, denied, expired (5 minutes), cancelled (the request aborted, Stop, or the turn ended).

**Invariants:** only the recorded answerer decides, and only while they may still post in the chat. A second answer falls through to the agent, which answers 409. An approval decided after Stop is refused under the chat lock.

| From | To | Trigger | Guard |
|---|---|---|---|
| none | pending | `requestToolApproval` | the call needs approval for that member and tool |
| pending | approved, denied | `answerToolApproval` (`POST /api/chats/:chat/questions/:id`) | the answerer, who may still post in the chat; still pending after that check |
| pending | expired | timer | — |
| pending | cancelled | request aborted, `cancelToolApprovalsOf` on Stop or turn end | — |

Agent questions that are not approvals go to the runtime through `forwardToAgent`, which checks `chat.post` and whether the member may prompt. The agent closes them on restart or interrupt.

## Delegations

`delegations` (`packages/conversation/src/operations/delegate-task.ts`). **States:** `running`, `finished`, `failed`, `stopped`. Every write requires `status = 'running'`, so the final states never change again, and a delegation's token works only while it runs. Liveness is an in-memory map, and the agent sweep fails delegations missing from it.

| From | To | Trigger |
|---|---|---|
| none | running | `delegateTask` |
| running | finished, failed | `runDelegation` ends |
| running | stopped | `check_task` cancel, Stop (`interruptAgent`), turn end (`finishAgentTurn`) |
| running | failed | `failUntrackedDelegations`, from the agent sweep |

## Chats and messages

**Chat:** active → archived (final, `workspace.archiveChat`, removes the runtime). *Frozen* is derived, not stored: a runtime chat whose owner's membership is removed or whose guest access ended. A transfer by a member who manages members unfreezes it.

**Message:** live → edited, live → deleted (text and attachment names redacted by the only allowed event-store exception). Only the author edits or deletes, only while the message is live, under the chat lock. In a runtime chat, only a prompt still waiting can change.

**Pull request card:** open or draft → merged or closed, from webhooks; merged is final, and events older than the stored `updated_at` are ignored.

**Quality gates loop:** working → running → reviewing, waiting for CI or handing off → done or stopped. Each job re-reads the loop under the chat lock and checks its step.

**Read markers** only move forward (`greatest()`).

## Identity and access

| Machine | States | Transitions and guards |
|---|---|---|
| Invitation | pending, expired (past `expires_at`), accepted, revoked | invite (no active member, no open invite, role grantable); revoke (row lock); accept on sign-in (`for update`, open, not expired, workspace live). Accepted and revoked are final. |
| Membership | active, removed, active again | remove or change role locks every admin row, so the last admin stays; removal ends sessions and records a sign-out, deletes the GitHub connection and keys, and queues `workspace.member-removed`; rejoining reuses the row. |
| Session | live, expired, dormant (a provider or guest access no longer opens the workspace), deleted | opened by `openSessions`, which takes a share lock on the membership so it waits for a removal in progress; checked on every request by `findMemberIn`, which also refuses a session signed in at or before the member's last sign-out in that workspace; deleted by logout, sign out everywhere, removal, an SSO or domain change, workspace deletion or suspension, or the daily sweep; none opens in a suspended workspace. Deleting it, or changing when a guest's access ends, fires `sessions_ended`, which closes streams and the Zero socket of every ended session; the watcher also checks again when the earliest access end among the sessions it watches comes, so a guest stops syncing the moment their access ends, not at the daily sweep. |
| Guest email code | issued, used, exhausted (5 tries), expired | a new code replaces the old; use is `for update`, then delete. |
| Domain claim | pending, verified, reserved (its workspace is deleted), released | verify is a compare-and-swap on the token after the DNS check; the unique index stops a second workspace. A deleted workspace's claims stay reserved without effect on sign-in or invitations, come back on restore, and go with the erase. |
| GitHub connection | none, connected, expired, needs reconnection | connect only from the browser signed in as the member who started it; refresh is a compare-and-swap on the single-use refresh token; a refused refresh token marks it for reconnection. |
| Workspace | active, suspended, deleted, halted, releasing, deleting, gone | deletion ends sessions, keeps its domain claims reserved, and cancels queued jobs *except* the cleanup jobs (`workspaceCleanupJobTypes`), which alone know about keys, tool servers and containers already removed from the rows; an operator can restore it until `purge_at`. Suspension ([decision 0052](../decisions/0052-workspace-suspension-and-operator-log.md)) ends sessions, keeps claims in force, and cancels nothing: the worker holds its queued jobs except the cleanup jobs, and its halt job, run at once and after the job lease with a share lock on the workspace row, stops running runtimes, records starting or installing ones as stopped (their bring-up then stops the sandbox), removes only those still being created, drops warm runtimes and wants its created hosts stopped. Resuming clears `suspended_at`, wants its created hosts kept on running again and queues its sweeps. A suspended workspace can still be deleted; a deleted one is neither suspended nor resumed, and its runtimes' model and delegation tokens are refused while it is suspended. |
| Onboarding task | open, completed, skipped | no way back. |

## Budgets and usage

- **Usage sync mark** only moves forward, by compare-and-swap. Model calls are inserted with `on conflict do nothing`, and totals grow only from the rows actually inserted, so a retried or concurrent sync never counts twice.
- **Budget alert** per member, period and threshold: none → alerted at 80% → alerted at 100%. The alert's id is deterministic, so an alert and its event are recorded once. Changing the role's budget clears the alerts of the period.
- **Hard stop** reads `model_calls` directly. It lags the sync by about 10 seconds while turns run, by design: the sync waits a minute only after a run that read no call while no chat of the workspace had a turn running through the gateway, and a turn that starts queues the next sync, or brings it forward, to within 10 seconds ([decision 0014](../decisions/0014-hard-stop-budgets.md)).

## Agent process, streams and upgrades

- **Agent conversation** (`apps/agent/src/agent.ts`): starting → idle → running → finished, error from anywhere, and restart back to starting. Prompts run one after another. A prompt id already seen re-sends its stored `turn_end`.
- **Server stream per chat** (`apps/server/src/agent-bridge/bridge.ts`): reconnects with the last stored event's sequence number and drops replayed duplicates.
- **Browser stream** (`apps/web/src/app/factory.ts`): one socket per workspace, from connecting to open to closed. While anyone listens it retries with backoff, and a 4001 close renews the session first.
- **CLI upgrade** (`apps/cli/src/upgrade-steps.ts`): pull the new images from a staged copy of the release, stop everything but Postgres, back up, write the new release files and version, start. A failed step undoes the steps before it, in reverse. An interruption before the files are written leaves the install at the version that runs, so running the upgrade again works.

## Reachable invalid states

Each finding below was confirmed by reading the code. The regression tests named here were written with the fixes, but the integration and docker tests have not run yet: this environment has neither Postgres nor Docker. Unit tests, lint, type checks and boundary checks pass.

### Fixed, grouped by issue

**1. A GitHub or tool account could be attached to another member.** Security, high.

- **What happened:** the connect callback trusted its signed state, which names only the workspace and member, and was reachable from any browser for 10 minutes. A member who sent their authorize link to a colleague who had already authorized the app got the colleague's GitHub tokens stored on their own member. They could then push and open or approve pull requests as the colleague.
- **Fix:** the callback stores tokens only when the browser holds a live session in that workspace for the member named in the state.
- **Test:** `repos.integration.test.ts`. The callback from Bob's browser and from a browser without a session is refused, nothing is stored, and the same code then succeeds in Alice's browser.
- **Tool sign-ins had the same flaw:** the consent callback (`/gateway-oauth/api/oauth/callback`) forwarded any code to the gateway, so a member who sent their sign-in link to a colleague got the colleague's account at the tool on their own gateway key. **Fix:** starting a sign-in (Connect, or an admin adding or editing a server) sets a cookie named from the OAuth `state`, path `/gateway-oauth`, `HttpOnly`, `SameSite=Lax`, for an hour; the callback passes the code to the gateway only when that cookie comes with it, then clears it. **Test:** `tool-connections.integration.test.ts`.

**2. An ended session could come back.** Security, medium.

- **Path A:** copying a session into another workspace (`POST /auth/sessions`) checked the sign-out mark in one statement and inserted in another. A "sign out everywhere" committing in between left a live session, and request-time checks never read the sign-out mark.
- **Path B:** a session opened while its member was being removed survived the removal, and worked again if they were invited back.
- **Fix:** every request refuses a session signed in at or before the member's last sign-out in that workspace. Removing a member records a sign-out. `openSessions` takes a share lock on the membership, so it waits for a removal in progress.
- **Tests:** `auth.integration.test.ts` and `workspace-members.integration.test.ts`.

**3. Deleting a workspace leaked gateway keys.** Data and credentials, medium.

- **What happened:** deletion deleted every queued job, including the queued `profile.gateway-sync`, `profile.tool-server-removal` and `runtime.*` cleanup jobs. For a key, tool server or container already removed from the rows, that job was the only record of what remained. The purge rebuilds its work from the rows, so a member's provider key stayed in the gateway after the purge.
- **Fix:** deletion keeps the cleanup job types, and the purge waits for them.
- **Test:** `workspace-deletion.integration.test.ts`.

**4. A frozen chat kept working.** Access, medium.

- **Frozen chats:** when the owner's removal stopped a turn, closing it queued the next prompt. That prompt (from another participant, so not joined into the turn) restarted the runtime and ran a turn in the frozen chat. A prompt job already queued, or a message sent while the removal committed, did the same.
- **Approvals:** a participant removed from a chat could still answer the tool approval they were the answerer of.
- **Fix:** `beginAgentTurn` skips waiting prompts of a frozen chat with the frozen notice, under the chat lock. `promptAgent` and `startAgentSession` return before starting the runtime of a frozen chat; if the chat was unfrozen in between, `promptAgent` releases the turn it took and runs the prompt again, `wakeWorkspace` refuses it with `chat_frozen` (400, as for a message or an upload), and the workspace panel offers no Wake there and says why. `answerToolApproval` requires `chat.post`.
- **Tests:** `agent-bridge.integration.test.ts`, `guest-rights.integration.test.ts` and `prompt-agent.test.ts`.

**5. Runtime lifecycle.** Availability and capacity.

- **Stuck forever (medium):** a job abandoned on its last attempt (its lease ran out, for example during a deploy) is marked failed without running its handler, so a runtime could stay in `creating`, `starting`, `installing`, `stopping` or `removing` indefinitely. The chat showed "Starting…" and its prompt polled every 500 ms forever, because no sweep, ensure or retry acts on those states. **Fix:** the sweep settles such a runtime after 6 hours, as the last attempt would have. **Tests:** `runtime.test.ts` and `runtimes.integration.test.ts`.
- **Overcommitted host (medium):** two placements for different chats on the same host. The second waited on the host row lock, then counted the host's runtimes with the snapshot taken before the wait, missing the runtime the first had just placed, and so overcommitted a full host. Pool fills had the same flaw against placements. **Fix:** lock the hosts, then count in a second statement. **Test:** `runtimes.integration.test.ts`.
- **Discarded container (low):** the hello's discard read runtime rows, then warm rows. A warm runtime claimed between the two reads was in neither set, and its container was removed under a running chat. **Fix:** read warm rows first. **Test:** `discard-unknown-runtimes.test.ts`.
- **Host marked offline (low):** an old connection closing while the host's new hello was in flight queued an offline write after that hello. The write took the reconnected host offline and deleted its warm runtimes. **Fix:** the queued write is skipped if a newer connection has registered. **Test:** `runtime-hosts.integration.test.ts`.

**6. An interrupted upgrade could not be retried.** Operations, medium.

- **What happened:** `spyria upgrade` and the in-app upgrade wrote the new `.env` and `compose.yml` before the long image pull. An interruption during the pull left the old release running under files naming the new version. The in-app upgrade then refused with "Spyria runs X, which is not older than X". A rerun from the machine treated the new version as the previous one, so going back after a failed start never restored the real one.
- **Fix:** the new images are pulled from a staged copy of the release, and the files are written only after the stop and the backup.
- **Tests:** `upgrade-steps.test.ts`, and `upgrade.docker.test.ts`, which checks that no staged copy is left.

**7. A restored workspace lost its verified domains.** Access, low.

- **What happened:** deletion deleted the workspace's domain claims, so a restore came back without them: members of the domain no longer signed in through its provider, guest email codes stopped, and another workspace could have claimed the domain in between.
- **Fix:** deletion keeps the claims. While the workspace is deleted they only reserve the domain: the readers that route sign-ins, refuse account sign-in, invitations or workspace creation, and gate guest email codes skip a deleted workspace's claims, and so does `provider_opens_workspace`, which decides whether a session opens and stays live. The erase deletes them.
- **Tests:** `workspace-deletion.integration.test.ts`, and `domain-claims.integration.test.ts`, whose deletion assertion now expects the claim kept. The first checks that a member of the domain opens a session in another workspace while the claiming one is deleted, and no longer once it is restored.

### Open, by impact

| Finding | Impact | Why it is still open |
|---|---|---|
| A usage sync that read the old budget can re-record 80%/100% alerts that a budget raise just cleared | A false alert for the rest of the period, which also hides the real one | Needs a lock on the role's budget shared by the sync and the change |
| Concurrent session restarts in the agent (two restart jobs, or a user restart racing the automatic one) can leave the conversation in error or replay its history as new events | The chat needs another restart | Restart jobs need a serial key per chat, and `restart` needs to wait for the previous one |
| After a message joins a running turn, a viewer who reconnects gets the live reply under the original prompt and loses the text streamed before | Display only, until the reply is stored | The snapshot must use `shownPromptIdOf()` like the live frames |
| A turn closed without Stop (the sweep, a refusal, a normal end) marks its delegations stopped but does not interrupt their sub-conversations; a Stop during a delegation's start misses it | A model call already in flight completes | Small fix in `finishAgentTurn` and `cancelDelegation` |
| Saving GitHub App settings and editing a workspace connection read outside their write transaction, so concurrent saves can undo a secret rotation or a tool review | Rare admin race; a review lost can re-allow a write tool | Needs the read moved into the transaction with a row lock |
| A rescheduled job keeps its attempt count, so four transient errors during a long warm-up preparation fail it | A warm runtime is rebuilt an hour later | Reschedules should not count toward failures |
| A sweep that succeeds but whose "done" write fails is recorded as failed and blocks that sweep type's re-enqueue for an hour | Delayed sweeps | Minor |
