# Gate register

Every rule of the architecture standard (`.agents/skills/architecture`) and what makes it true here. `bun run check:all` runs every automated gate: Biome, typecheck, dependency-cruiser (`.dependency-cruiser.cjs`), unit tests, build and bundle gates (`scripts/check-bundle.ts`), integration tests, e2e. "Review" means no tool checks it; the reason follows.

## Applied

| Rule | Name | Mechanism |
|---|---|---|
| L1 | Exhaustive layers | depcruise `layers-are-exhaustive` |
| L2 | Direction decides the layer | review: placement is a judgment (server wiring entrypoints are a recorded decision) |
| L3a | Layer import table | depcruise `domain-imports-nothing-above`, `contracts-import-domain-only`, `operations-import-contracts-and-domain`, `queries-import-domain-only`, `integrations-import-contracts-and-domain`, `entrypoints-never-import-integrations` |
| L3b | Siblings never import each other | the same layer rules |
| L4 | Pure domain and kernel | depcruise `domain-imports-no-third-party-package`, `kernel-imports-nothing`; `packages/kernel/package.json` has no dependencies |
| L5 | Vendor SDKs at the edges | depcruise covers `domain/` only (L4 rule); `contracts/` and `operations/` by review |
| L6 | Contracts speak domain types | review: signatures are read, not checked |
| L7a | Business logic in operations and domain | review |
| L7b | Shared mechanics in shared packages | review |
| L8 | No cycles | depcruise `no-cycles` |
| L9a | Read path bypasses operations | depcruise layer rules (only entrypoints may import `queries/`) |
| L9b | Queries return frozen shapes | review |
| L9c | Concrete read path | review |
| L10a | Deciding reads through the unit of work | review: repositories come from each context's `UnitOfWork`; runtime host reads lock the row first (`lockRuntimeHost`, `for update` on the hash lookups), proven by integration `runtime-hosts` "removing a host ... refuses its token afterwards" (a lost update undid removals before the lock); runtime operations and jobs lock the runtime row (and `ensureRuntimeRunning` the chat row and the workspace's host rows) before deciding (`lockRuntimes`, `lockRuntimeHostLoads`), proven by integration `runtimes` "ten concurrent ensureRuntimeRunning calls ... create one runtime and one create command" |
| L10b | Operations never import queries | depcruise `operations-import-contracts-and-domain` |
| L11 | Bulk access is a declared shape | review |
| B1 | One published surface | depcruise `context-reachable-only-through-its-entries` (entries `client`, `server`, `published`, see `decisions.md`) |
| B2 | No reaching into internals | depcruise `context-reachable-only-through-its-entries`, `contexts-import-each-other-only-from-integrations`, `published-entry-imported-only-from-integrations`, `client-entry-imported-only-by-web`, `server-entry-imported-only-by-server-and-web-composition-root` |
| B3 | Surface documented where published | review: the entry files are the surface |
| B5a | Closed shared layer | depcruise `context-reachable-only-through-its-entries`, `panel-imported-only-by-apps`, `server-imports-only-server-entries-kernel-and-db`; a new shared package by review |
| C1 | Contracts in `contracts/` | review |
| C2a | Interfaces for seams | review |
| C3 | Static conformance | typecheck: every integration factory declares its contract as return type (`createZeroTransactor(...): ProfileTransactor`, `createZeroRuntimeChatStarter(...): RuntimeChatStarter`, ...) |
| C4 | Dependencies as parameters | review |
| C5a | One composition root | depcruise `packages-never-import-apps`, `drizzle-zero-config-imported-only-by-the-generated-zero-schema`; roots are `apps/web/src/app/factory.ts`, `apps/server/src/index.ts` and the server wiring entrypoints |
| C5b | Only the root names implementations | review |
| C6a | Declared scopes | review: transactors are per mutation, the job worker per process |
| C6b | Scope factories and teardown | review |
| V1 | UTC datetimes | review: `timestamptz` columns, epoch milliseconds in Zero |
| V2 | Monotonic durations | review |
| V3 | One type per identifier | typecheck: branded ids in `packages/kernel/src/ids.ts` |
| V4a | Immutable value objects | review |
| V4b | Invariants on construction | unit `domain.test.ts` of workspace (`Name`), conversation (`MessageBody`), profile (`DisplayName`, `Secret`) |
| V6 | Self-redacting values | unit `profile/src/domain/domain.test.ts` "Secret redacts itself in text, JSON and inspection" |
| RS5 | Deadlines | review: a host request times out after 180 s on the server; a relayed HTTP call after the caller's `timeoutMilliseconds`, at most 120 s, on `spyria-host`; an unidentified host socket is closed after 10 s; a starting runtime gets 15 s to answer `/ready` (1 s per probe); an Agent Server call through the relay after 30 s; the agent bridge waits at most 5 s for a new event socket's first frame before sending a prompt; an agent turn ends after 10 minutes without a stored event (`agent.sweep`, every minute, integration `runtime-state` "the sweep keeps a silent turn spyria-agent still runs ..., ends a silent turn spyria-agent finished ..."), and a reopened turn the Agent Server no longer runs is closed after a 1 s catch-up; the session classifier call is abandoned after 3 s and the prompter's best reachable medium model is used (integration `session-routing` "after $title the first prompt routes to $model", e2e `04-agent/models` "only an OpenAI key" (low confidence, medium model)) |
| G3 | Config-derived ids from a map | review |
| G4a | Credentials in a redacting type | `Secret` (V6); members' provider keys go to the gateway and Spyria keeps only a `gateway:<provider>/<key id>` reference and `last4`: integration `profile-mutators` "adding a credential stores the secret in the gateway ... Spyria keeps no secret and logs nothing" (every public table scanned for the secret and the virtual key value), e2e `06-connectors/llm-keys` "I add an API key shown only by its last 4 characters"; runtime host claim codes and tokens are stored as SHA-512 only and never logged: integration `runtime-hosts` "... whose hash only is stored", "neither a claim code nor a host token is ever logged" (console spies on server paths); the runtime API key is not stored: the server derives it from `SPYRIA_SECRETS_KEY` and the runtime id (integration `runtimes` "ensureRuntimeRunning places a runtime ..." checks the key sent to the host; runtimes keyed before the derivation are replaced on their next prompt: "a runtime the key migration marked outdated ..."), and it never reaches Zero rows or logs: integration `runtimes` "the API key never reaches Zero rows or logs ..."; the per-runtime LLM token is stored as SHA-512 only (`llm_token_hash`), and neither the key nor the token reaches a stream frame or a log: integration `agent-bridge` "stream frames reach browsers of the chat workspace only, and no secret reaches a frame or a log"; no provider key or virtual key reaches a relay frame sent to a host or a log: integration `llm-relay` 1; members' tool sign-ins keep only the catalogue server's id and a status mirror: OAuth tokens, client secrets and shared-login headers stay in the gateway, and no token, client secret or virtual key reaches a table, a log or a frame to a host: integration `tool-connections` "no OAuth token, client secret or virtual key reaches Spyria tables, logs or frames to hosts"; the tool endpoints act on the session member's own key only: "a member acts only on their own key ..."; the bundle gate refuses `token_hash`, `agent_conversation_id` and gateway admin paths in client assets; a subscription session ("On my machine") never sets a base URL, a model or a secret, so the Claude sign-in never leaves the member's machine for the relay: unit `spyria-agent-client` "a subscription session launches Claude Code without the relay ...", e2e `05-machines/machine-sessions` "choosing Claude Code on my machine starts the session with no prompt ..." (the first prompt is answered on the subscription and its usage reads not metered); its runtime token reaches Spyria tools only and is refused for model calls: integration `llm-relay` "a machine session’s runtime token is refused for model calls before the gateway" |
| S2 | Queries carry a tenant scope | every synced query takes `ctx` (`packages/db/src/zero-queries.ts`); `runtimeHosts` also requires `ctx.role = 'admin'` for workspace hosts, and a member's machine (`owner_id`) reaches its owner only (admins get a count through `/api/runtime-hosts/machines`), integration `runtime-hosts` "a machine is read and removed by its owner only ..."; integration `api` "crafted query arguments cannot reach another workspace or member", `runtime-hosts` "only the admins of the workspace read its hosts through Zero, never a hash", `runtimes` "... other workspaces never see the runtime"; the usage sync reads gateway logs filtered on the workspace label and drops rows of another workspace, integration `usage` "logs of other workspaces are ignored" |
| S3 | Cross-tenant denial tests | integration `constraints` "refuses %s" (cross-tenant writes), `api` crafted queries, `auth` "Bob ... reads Acme only", `workspace-mutators` and `conversation-mutators` "refuses arguments naming another workspace", `api` "workspace connections and the access of roles are visible to every member of their workspace only", `runtime-hosts` "a member cannot remove a host and the admin of another workspace cannot reach it", "renewing refuses a member and the admin of another workspace"; e2e `05-machines/workspace-hosts` "without the runtime hosts permission" and the host lifecycle (a removed host refused); integration `agent-bridge` "stream frames reach browsers of the chat workspace only ..." (another workspace's token and an unauthenticated socket get no frame); integration `runtime-state` Stop and Retry from a session of another workspace change nothing (with its own or the target workspace id); the chat routing read (`/api/chats/:chatId/routing`) and `conversation.updateChatRouting` are scoped to the session's workspace, and a model switch is refused for a model the switching member's keys cannot reach (integration `session-routing`) |
| TX1a | Operation owns its boundary | typecheck: operations take the context's `Transactor` and run in `run(work)` |
| TX1b | Repositories from the handle | review: `UnitOfWork` is the only source |
| TX2 | Savepoints | `apps/server/src/job-worker.ts` savepoint per handler; integration `job-worker` "a throwing job is retried ..." |
| TX3 | Cross-context change commits together | one Postgres transaction per mutator, no outbox needed while one database serves every context; integration `runtime-from-thread` "startRuntimeFromMessage rolls the new chat back ..." |
| TX5b | Idempotent consumers | integration `agent-bridge` "each step is stored once and updated by its final call ...", `machine-session` "a socket dropped mid-turn resumes after the last stored seq: no event lost, none stored or streamed twice" (a duplicated frame and a replay after reconnect are ignored by the event id), "prompts the prompter sends while their turn runs join that turn in order, each exactly once, even with two workers"; runtime jobs act only when the locked row is in their state and check the container's status before `create`, `stop` or `remove` (integration `runtimes` "commands to an offline host retry ...", where a retried and a re-enqueued `stop` run for one runtime); Stop, the sweep and reopen end a turn only if it is still the prompt they read (`closeAgentTurn` under the chat row lock): integration `runtime-state` "a Stop whose interrupt arrives after the turn already finished ends the turn once"; a waiting notice is added once per prompt (`hasNotice`), integration `runtime-state` "a prompt while the host is offline gets one notice ..." and "on reconnect, ... a turn whose conversation is gone ends with a notice"; usage sync: `model_calls` keyed by the gateway log id, aggregates incremented only for inserted rows, integration `usage` "the sync records each gateway call once across overlapping windows and reruns" |
| TX6 | Stated ordering | per-chat `seq` under the chat row lock, unique `(chat_id, seq)`; integration `event-store` "unique gap-free seqs per chat", `constraints` duplicate seq |
| TX7 | Retry bound, dead letter, replay | integration `job-worker` (5 attempts, `jobs:failed`, `jobs:retry`), `event-store` rebuild tests; `runtime.create` and `runtime.start` record `failed/create_failed` or `failed/start_failed` on their last attempt instead of dead-lettering, and `hello` re-enqueues `stop` and `remove` for rows left `stopping` or `removing` |
| E1a | Typed error hierarchy with codes | review: `WorkspaceError`, `ConversationError`, `ProfileError`, `RuntimeError`, `UsageError` carry `code`, and kinds every context shares (`ChatNotFound`, `ForeignWorkspace`, `MemberNotFound`) are the kernel's; unit `kernel/src/errors.test.ts` "every error code is declared once across the packages", so a refusal read back on the client (`domainErrorOf`, from a mutator result or an HTTP answer) is its own kind again |
| E1b | Error kinds are types | review |
| E2 | Context on the original error | review |
| E3 | Re-raise without re-wrapping | review |
| E4 | Security failures propagate | unit `session-tokens.test.ts`; integration `auth` refusals, `app` "%s refuses a request without a bearer token" and `api` "%s refuses with 403 a valid token without membership" on every `/api/*` route |
| E5 | Degradation by contract, by type | review; the `/mcp` relay answers every failed `tools/call` (gateway unreachable, 5xx, not connected, not allowed, server down) as an MCP error result with HTTP 200, never a 5xx that would disable the Agent Server's MCP client for the conversation: integration `tool-connections` "session headers pass through, gateway failures become error results instead of 5xx ..." |
| E8 | Inputs validated once at entry | zod mutator schemas in `entrypoints/mutators.ts`; integration `workspace-mutators` "refuses invalid arguments", `profile-mutators` "refuses blank, missing or malformed fields"; zod schemas on every synced query that takes arguments (`packages/db/src/zero-queries.ts`), unit `zero-queries` "every synced query either takes no arguments or validates them ..." |
| E9 | Exceptions are the error channel | review |
| RS1 | Retry policy in the operation | review: the job worker owns job retries |
| RS2 | Retries need idempotency | review: a job handler commits with its `done` mark (TX5b) |
| AS1 | No blocking I/O on the loop | review |
| AS2 | No fire-and-forget | review |
| AS4 | Sync or async, not both | review |
| AS5 | Declared synchronization | review: shared state is in Postgres under row locks |
| O6 | Outcome logged once | integration `job-worker` "a throwing job is retried ..., then dead" (logged once), `profile-mutators` "logs no secret" |
| T1a | Every collaborator tested | review |
| T1b | Transport fakes only at the transport | review |
| T2a | Units against stubs | review |
| T2b | Substitution through contracts | review: no `mock.module` in the repository |
| T3 | Real dependencies in containers | integration tests on the compose Postgres 18 from a template (`packages/db/src/postgres/testing.ts`) and one shared zero-cache (`apps/server/src/testing/testing.ts`); e2e on real zero-cache and Dex; integration `sandbox` drives the local Docker through a real `spyria-host`, including one full runtime lifecycle through the jobs (create, ready, stop, start with the same key and files, remove with its volumes), skipped with a message when Docker or the pinned image is missing; integration `personal-host` drives a real `spyria-host --personal` (credentials volume, allowlist refusals, conversation create and delete, signed-in report) |
| T9a | Parametrized matrices | review (`test.each` in `constraints.integration.test.ts`) |
| T9b | Composed requests asserted | review |
| T10 | Critical journeys end to end | Playwright `apps/web/e2e/**/*.spec.ts` against the full stack per worker; the `platform` project (`e2e/00-platform`: reset, sync, agent stream and gateway canaries) runs first as a dependency of `e2e`, and a failure stops the run with an infrastructure message (`e2e/platform-gate.ts`) |
| T11 | No masked flakes | `playwright.config.ts` sets no retries; quarantine by review |
| N2 | Strict type checker | typecheck: `tsconfig.base.json` `strict`, `noUncheckedIndexedAccess`, TypeScript pinned; no `ts-ignore` or `ts-expect-error` |
| N4 | Names state behaviour | review |
| N5 | One verb, one meaning | review |
| N6 | One name per concept | review |

## Project gates

| Gate | Mechanism |
|---|---|
| Boundary rules read the sources | dependency-cruiser does not support TypeScript 7 and parses through `@swc/core`; `scripts/check-boundaries.ts` (`check:boundaries`) also writes forbidden imports into `__boundary-probes__` directories (a value import, a type-only import, TypeScript-only syntax, a `.tsx` component, a host import of `@spyria/*`) and fails unless each is caught by its rule |
| Main chunk at most 250 kB | `scripts/check-bundle.ts` on `apps/web/dist`; its failure asks to move a route or a vendor library into a lazy chunk before raising the limit |
| React, react-dom, react-router and Zero installed once | `scripts/check-bundle.ts` resolves each from `apps/web` and every package declaring it, and fails when they reach different installs (a lockfile duplicate or a stale install); the main chunk must also hold one React version |
| Markdown and highlighting stay lazy | `scripts/check-bundle.ts` fails when the main chunk contains `Load image from` (Markdown) or `registerLanguage` (highlight.js) |
| Model output never renders raw HTML | unit `Markdown.test.tsx` (script and `onerror` tags as text, image placeholder, link attributes, no `javascript:`); e2e `04-agent/steps` "Markdown answers" |
| No server-only SQL in client assets | `scripts/check-bundle.ts` fails on `into events`, `into sessions`, `skip locked`, `for update`, `into jobs`, `into llm_credentials`, `member_gateway_keys`, `claim_code_hash`, `token_hash` (and so `llm_token_hash`), `agent_turn_failure`, `agent_conversation_id` or `api/governance` in any client asset; server SQL that runs in shared mutator code lives in `@spyria/db/server-writes`, whose `browser` condition points at stubs |
| `workspace_id` on every table but the instance tables `users`, `account_identities`, `workspace_links`, `operator_log` and `spyria_upgrade_requests` | integration `schema` "every table except the instance tables, users, account_identities, workspace_links, operator_log and spyria_upgrade_requests, carries a non-null workspace_id" |
| Append-only events | trigger plus integration `constraints` "rejects UPDATE and DELETE on events" (code and message) |
| Expiring history | trigger plus integration `constraints` "an event is deleted as expired history only when…": a delete inside the period, without the setting, naming another workspace, on Team, on a suspended workspace, or of a chat event is refused |
| History hidden from every message query | unit `zero-queries` "every synced query, and every subquery in it, that reads messages keeps to the history period" |
| Operator API signed, single use and metadata only | unit `operator-requests` "a request is refused once too old or too early, signed with another key, or with any part changed", "a signature is accepted once, then refused until it expires, and forgotten after"; integration `operator` "a request without the operator signature, signed with another secret, signed over five minutes ago, or sent a second time is refused and changes nothing" and "the operator lists every workspace with its metadata only ..." (the exact fields of each workspace) |
| Zero publication = Zero schema | integration `schema` "the zero publication replicates exactly ..." |
| Server code never reaches client code | depcruise `server-and-published-entries-never-reach-client-code`, `postgres-drizzle-and-server-never-reach-client-code`, `zero-schema-queries-and-server-writes-never-reach-client-or-server-only-code`; unit `app.test.ts` "loads every context server entry without React or client code" |
| No Node built-in in package code | depcruise `packages-never-import-node-builtins` (test files and `testing.ts` aside): the web composition root imports context `./server` entries, and Vite dev serves them to the browser, where a `node:` import blanks the app while the build passes |
| Test code unreachable from production | depcruise `test-only-modules-unreachable-from-production-entries`; integration `auth` "without test hooks ..." |
| `spyria-host`, spyria-agent and the `spyria` tool are self-contained | depcruise `standalone-apps-import-nothing-from-spyria` (also bare `@spyria/` specifiers), `standalone-apps-imported-by-nothing`; proven by a probe import in `scripts/check-boundaries.ts` |
| `spyria-host` command set | unit `apps/host/src/commands.test.ts`: only create, prepare, start, stop, remove and status, the image prefix (also for `prepare`, and integration `runtimes` "a runtime on a workspace host or on a machine only ever gets Spyria's content ID…"), no extra request field (host paths, ports, privileges, capabilities, network, user, environment), runtime id and API key patterns, relay paths on the Agent Server origin only |
| Agent Server hardening | unit `commands.test.ts` "creates the container with exactly the hardening flags"; integration `sandbox` inspects the created container's `HostConfig` (user 10001, `CapDrop ALL`, `no-new-privileges`, read-only root, 2 GiB, 2 CPUs, 512 PIDs, no port, no bind, named volumes only) |
| Runtime host secrets never replicated | `claim_code_hash`, `token_hash` and `runtimes.llm_token_hash` are left out of the Zero schema and the `spyria_zero` column list (integration `schema` "the zero publication replicates exactly ...", `runtime-hosts` and `runtimes` publication checks); bundle gate fails on them in client assets |
| Content Security Policy | unit `app.test.ts` "the web app runs only its own scripts and frames web pages and reports, while a report runs in a sandbox of its own" (app: `script-src 'self'`, no objects, never framed; `/report-frame.html`: `sandbox allow-scripts`, framed by the app only) |

## Dormant

| Rule | Name | Trigger |
|---|---|---|
| B4a | Versioned incompatible change | a surface with independent consumers (public API, event-triggered agents) |
| B4b | Mechanical incompatibility check | same as B4a |
| V5a | Exact money | billing or budgets (Phase 6); usage cost is mock integer cents today |
| V5b | Currency on money | same as V5a (`Money` in `@spyria/kernel`) |
| V5c | One rounding policy | same as V5a |
| G4b | Credentials from a secrets manager | members' LLM keys: the gateway (2.2.1); Spyria's own secrets (token secret, gateway admin password, `BIFROST_ENCRYPTION_KEY`): first deployment |
| G4c | Credential rotation | `SPYRIA_SECRETS_KEY` rotates (see S7); the other credentials: same as G4b |
| G5 | Flags through a contract | the first runtime flag |
| S7 | Encryption and key custody | LLM keys are encrypted at rest by the gateway (AES-256-GCM from `BIFROST_ENCRYPTION_KEY`, write-only through its API, Spyria holds references); `SPYRIA_SECRETS_KEY` seals stored secrets (AES-GCM, key id in each sealed value) and derives the runtime API key, never stored; it rotates through `SPYRIA_PREVIOUS_SECRETS_KEYS` and `secrets:reseal` (`secret-box.test.ts`, `reseal-secrets.integration.test.ts`, `runtimes.integration.test.ts`); still open: TLS and disk encryption at first deployment |
| — | No `TRUNCATE` on `events` | first deployment: the production role holds no `TRUNCATE` on `events` (the e2e reset needs it) |
| TX4 | Compensations | applied to key custody only: a failed Spyria commit deletes the gateway key just created, a failed virtual key write removes the new row and key (integration `profile-mutators` "a failed Spyria commit ...", "a failed virtual key write ..."); a general cross-context orchestrator waits for Phase 2 |
| E6 | Unwrap aggregated errors | the first task group |
| E7 | Cancellation propagates | the first cancellable work (Phase 2 streaming) |
| RS4 | Retry budget | the first network dependency beyond Postgres (Phase 2 Gateway, Agent Server) |
| RS7 | Circuit breakers | same as RS4 |
| AS3 | Async-local scoped state | the first implicitly propagated scope (trace context, Phase 2) |
| T4 | Published fakes | a context consumes another's fake |
| T5 | Consumer-driven contracts | same as B4a |
| T6b | Mutation testing | a claim that every error branch is exercised |

## Never

C2b: TypeScript interfaces do not exist at runtime, so a runtime interface check cannot be written.

## Gaps

Rules that apply today without a mechanism, or with a known hole.

| Rule | Gap |
|---|---|
| S1 | no single policy component: membership is checked in `apps/server/src/auth/session-tokens.ts`, the workspace match in each mutator and transactor; roles arrive in Phase 3 |
| S8 | the CI job `secrets` runs gitleaks on every pull request and push to `develop`; no pre-commit scan, and none in `check:all` |
| G2 | `packages/db/src/postgres/client.ts` reads `DATABASE_URL` at module level |
| C7 | same module: importing `@spyria/db/postgres` reads configuration |
| C4 | `packages/conversation/src/operations/pending-approvals.ts`, `running-delegations.ts` and `browser-sessions.ts` keep in-process state at module level (waiting approvals, running sub-agents, members' browser streams and their timers), which lives only while the server runs and cannot be in Postgres |
| TX5a | `POST /api/llm-credentials` takes no idempotency key (Zero mutations are deduplicated by Zero's client mutation ids) |
| RS3 | job retries back off linearly (`attempts * 1 s`) without jitter or cap |
| RS6 | the postgres.js pool is bounded (default 10) but has no statement timeout |
| RS8 | no retry of serialization or deadlock failures around a mutator (only the e2e reset retries `40P01`) |
| O1, O2a, O2b, O3, O4, O5, O7 | no OpenTelemetry: server logs are plain `console` lines without trace ids, no spans, no `traceparent` across browser, server and zero-cache |
| O4, O7 | the model gateway exports no spans: the server forwards `traceparent` to Bifrost, but Bifrost v2.3.2's `otel` plugin puts the full prompt and answer in every span (`gen_ai.input.messages`, `gen_ai.output.messages`), even with `disable_content_logging`, so it stays off; a turn's trace ends at the server's model call span |
| T6a | no coverage measured |
| T7 | no property-based state machine for the event store or the transactors |
| N1 | return types are inferred, not annotated (`isolatedDeclarations` is off) |
| N3 | Biome `noExplicitAny` is only a warning, and warnings do not fail; zero explicit `any` today |

Known holes in applied rules: L5 is mechanical for `domain/` only; B5a does not catch a new shared package; T10's suite (214 tests) is wider than a bounded set of journeys.
