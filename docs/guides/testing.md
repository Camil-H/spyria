# Testing

Spyria's tests are layered: each behaviour is proved once, at the lowest layer that can prove it. This guide explains the layers and when to use each, the commands, the fakes that replace every outside service, the e2e conventions and how to chase a failure. The rules themselves are summarized in [`AGENTS.md`](../../AGENTS.md); the dev stack is described in [Development](./development.md).

## The layers

| Layer | Files | Proves | Runs on |
|---|---|---|---|
| Unit | `*.test.ts` next to the file | Pure logic with many cases: `domain/`, parsers, formatters. | `bun test`, no container. |
| Integration | `*.integration.test.ts` (mostly `apps/server/src`) | Server contracts, permission refusals, security invariants, data correctness, external contracts against fakes. | Its own test Postgres, gateway and Dex. |
| e2e | `apps/web/e2e/<segment>/<area>.spec.ts` | One user story per test: the happy path and the refusal a user sees. | Playwright against a full test stack per worker. |
| Docker | `*.docker.test.ts` | The host program and runtimes in real containers. | Docker, with the built runtime image. |

Pick the lowest layer that proves the behaviour, and do not repeat a check another layer already covers. A permission refusal, for example, is proved by an integration test; the e2e test shows only what the user sees when refused. Never weaken an assertion to make a test pass.

## Commands

```sh
bun run check:related      # while iterating: lint, typecheck, boundaries, then only the affected tests
bun run check:all          # everything below in order, failing fast; never touches the dev stack
bun run check:all --verify # does the last check:all match the current tree, and did it pass?
bun run typecheck
bun run lint               # biome; `bunx biome check --write .` fixes formatting and import order
bun run check:boundaries   # dependency-cruiser layer and context rules, and probes that prove they still read the sources
bun run check:locks        # the host and Pi lockfiles agree with their manifests and the root lock
bun run test               # unit tests
bun run test:integration   # integration tests
bun run check:bundle       # builds the web app and checks its main chunk
bun run test:e2e           # the e2e suite
bun run test:e2e:smoke     # only the tests tagged @smoke, after the platform gate
bun run test:e2e -- e2e/04-agent   # one segment (the platform gate still runs first)
bun run check:docker       # agent:build, then the docker tests
bun run smoke:prod         # the production Compose file under a throwaway name; not in check:all
bun run check:tofu         # OpenTofu fmt, validate and the tests with mock providers, for every module and example
bun run load:websockets    # server memory under many agent-stream sockets; not in check:all
```

`check:all` runs, in order: `lint`, `typecheck`, `check:boundaries`, `check:locks`, `test`, `check:bundle`, `test:integration`, `test:e2e`. `check:docker` runs `agent:build` and `test:docker:integration`. Both stop at the first failing step and end with the 20 slowest tests of each suite. In CI, the docker job sets `SPYRIA_BUILD_CACHE=gha`: `agent:build` then builds with `docker buildx` and keeps its layers in the GitHub Actions cache, and `check:docker` reports how long `agent:build` took as a notice on the run.

`check:bundle` builds the app and fails when the main chunk is over 250,000 bytes, when it contains code that belongs in a lazy chunk, when it holds more than one React version, when React, react-dom, react-router or Zero is installed more than once across the web app and the packages, or when any client asset contains server-only SQL (for example `into events` or `skip locked`).

`smoke:prod`: `bun run agent:build` then `bun run smoke:prod` (a few minutes). It runs the production file with `compose.build.yml` under a throwaway name (`spyria-smoke-<random>`) and generated secrets, then checks:

- every healthcheck and `/health`;
- `index.html` and a hashed asset, with cache headers;
- `/auth/mode` reports setup, and offers the first workspace only with the setup token;
- `/zero` reaches zero-cache through the server (HTTP and WebSocket).

It removes everything it created, even on failure, and skips the optional profiles.

`check:tofu` runs in CI when the modules change. Before a release, a real apply per cloud by hand proves what mock providers cannot: Postgres 18 in the chosen region, logical replication with the managed admin role, the platform's WebSocket limits, and HTTPS without Cloudflare.

### Before a pull request

Run `lint`, `typecheck`, `check:boundaries`, `check:locks` (after a dependency change) and `test` while you work, then `check:related` where Docker is available. Run `check:all` for changes to shared code (`packages/kernel`, `packages/db`, test helpers), and `check:docker` for the host, the agent, the images, the gateway config or the backups.

### How `check:related` chooses

`check:related [--base <ref>] [--plan <file>]` takes the uncommitted changes, untracked files included, plus the commits since the merge base of `<ref>` (default `HEAD`) and `HEAD`, so `--base origin/develop` ignores what `develop` gained since the branch started. It runs lint, typecheck and boundaries in parallel, builds dependency-cruiser's module graph, then selects:

- the unit and integration test files that changed, or that import a changed module directly or not;
- the e2e specs that changed or import a changed module, and the e2e segments of the changed app code:

| Changed code | e2e segments |
|---|---|
| `packages/conversation` | `02-chats`, `03-sharing`, `04-agent`, `07-dev-mode` |
| `packages/panel` | `02-chats`, `03-sharing`, `07-dev-mode` |
| `packages/profile` | `06-connectors` |
| `packages/runtime`, `apps/server/src/agent-bridge`, `apps/server/src/runtime-hosts` | `04-agent`, `05-machines` |
| `packages/usage` | `08-admin` |
| `packages/onboarding` | `01-access`, `08-admin` |
| `apps/server/src/github` | `07-dev-mode` |
| `apps/server/src/auth` | `01-access` |
| `apps/agent`, `apps/host` | `04-agent`, `05-machines`, `07-dev-mode` |

It prints what it selected and why. It runs a whole suite when it cannot decide:

- a changed file outside the module graph (a lock file, SQL, infra) runs every suite;
- `apps/server/src/testing/integration-setup.ts` runs every integration test;
- app code outside the table (`kernel`, `db`, `ui`, `session`, `workspace`, `apps/web/src`, the rest of `apps/server/src`), a web asset such as a stylesheet, or an e2e harness file (the test servers, `testing.ts`, the fake LLM, `playwright.config.ts`, `global-setup.ts`, `stack-ports.ts`, `platform-gate.ts`) runs the whole e2e suite.

Markdown, `.github/`, `.agents/`, `biome.json` and `.dependency-cruiser.cjs` select no test; a file in `scripts/` selects only its own unit test (`scripts/<name>.test.ts`), when it has one. It also says whether the change needs `check:docker` (the host, the agent, `infra`, the runtime hosts and agent bridge, the agent image and harness scripts, the `spyria` code its docker tests import, `deploy/compose.prod.yml` and the gateway config `deploy/bifrost.json`), `check:bundle` (the web app and the packages) and `check:tofu` (`deploy/tofu`, `deploy/bifrost.json` or `scripts/check-tofu.ts`), and prints `run check:docker too` or `run check:tofu too` when one is needed.

With `--plan <file>`, it runs nothing but the module graph and writes the selection as JSON for CI: `unit`, `integration` and `e2e` are `"all"` or a list of paths (empty runs nothing; e2e paths are relative to `apps/web`), `e2eRepeat` lists the changed specs, `docker`, `bundle` and `tofu` are booleans.

### What `check:all` records

`check:all` writes its full output to `.check/last-check-all.log` and a summary to `.check/last-check-all.json`: the `git stash create` fingerprint (HEAD when the tree is clean), HEAD, the tree hash of the working tree including untracked files, the exit code, and each step's result and duration. `--verify` compares that tree hash with the current tree and exits non-zero when they differ or the run failed, so you can tell whether a green run still applies.

### Removing or merging tests

A test may go only when another test still covers its behaviour and source coverage does not drop. Before the change, run the layer with `--coverage --coverage-reporter=lcov` and `bun scripts/test-coverage.ts save <layer> <lcov.info>`, which keeps the covered lines in `.check/coverage-baseline/`; after it, `bun scripts/test-coverage.ts compare <layer> <lcov.info> [<lcov.info of the other layers>...]` lists covered lines per package and per `apps/server/src` folder, every line now covered only by another layer, and exits non-zero on any line no layer covers any more. `bun scripts/test-timings.ts <report>` ranks the slowest tests and files of a JUnit or Playwright JSON report.

## CI

CI is `.github/workflows/ci.yml` and `.github/workflows/promote.yml` on GitHub Actions' standard runners ([decision 0021](../decisions/0021-ci-on-github-actions-through-develop.md)). Pull requests target `develop`.

| Job | On a pull request | On a push to `develop` |
|---|---|---|
| `plan` | `check:related --plan` against the merge base with `develop` | `check:related --plan --full` against `main`: everything below runs in full, unless `develop` differs from `main` only in documentation (`.md`, `.claude/`, `.agents/`), then no test job runs |
| `checks` | lint, typecheck, boundaries, locks | the same |
| `secrets` | gitleaks on the pull request's commits; fails when one adds a credential (key, token, private key) | gitleaks on the pushed commits |
| `unit` | the selected test files, or the whole suite | the whole suite |
| `integration` | the selected test files, or the whole suite, in 4 shards balanced by past file times | the whole suite, in 4 shards |
| `bundle` | when the web app or a package changed | always |
| `e2e` | the selected segments and specs, in 4 shards of 2 workers | the whole suite, in 4 shards |
| `e2e-repeat` | the changed specs, 3 times each, without retry | not run |
| `docker` | `check:docker` when the host, the agent, `infra`, the images, the gateway config or the backups changed | always |
| `tofu` | `check:tofu` when `deploy/tofu`, `deploy/bifrost.json` or the script changed | always |
| `ci-ok` | fails when any job failed or was cancelled; skipped jobs pass | the same |
| `report-failure` | not run | comments the failed jobs on each pull request merged since `main` |

`scripts/ci-suite.ts <suite> [shard]` runs one suite from the plan in `PLAN`. In CI, Playwright retries a failed test once, to show whether it is flaky or broken, and a test that passed only on retry still fails the job (`failOnFlakyTests`); a flaky test is fixed or deleted when found. Every failing test becomes an annotation of the job's check run (file, line, name and the first 20 lines of the error): Playwright's `github` reporter writes them for e2e, and `ci-suite.ts` writes them from Bun's JUnit report for unit and integration. A failed e2e shard keeps `apps/web/test-results` as an artifact for 7 days.

Integration shards share out the test files longest first by the times in `tests/integration-timings.json`, so every shard reads the same times and each file runs exactly once; a file not listed there counts as the median file. On `develop`, each shard keeps its JUnit report for 30 days as the `integration-timings-<shard>` artifact; to refresh the times when the shards drift apart, run `gh run download <run id> --pattern 'integration-timings-*' --dir .check/timings`, then `bun scripts/integration-shards.ts save .check/timings/*/*.xml`, and commit the file. The e2e jobs cache Chromium by Playwright version and install it without its system packages, which the runner image already has, and cache the e2e web build by a hash of its sources: `bun.lock`, the root `package.json` and `tsconfig.base.json`, `apps/web` without its e2e tests, and every package without its tests. Any change to those files builds it again; on a cache hit `SPYRIA_E2E_WEB_BUILT=true` tells the global setup to serve the restored build. A failed integration, e2e or docker job prints the last 200 lines of each `spyria-test-*` container's log, one folded group per container.

Runs on `develop` queue instead of cancelling each other, so each one finishes; on a pull request, a newer push cancels the run in progress. A run started by hand on a branch (**Actions → CI → Run workflow**, or `gh workflow run ci.yml --ref <branch>`) tests the branch as it is (not merged with `develop`), selecting what changed since `develop`, and gitleaks scans only the branch's commits since `develop`; on `develop` it runs the full suite; `harness-bumps.yml` starts one on each bump branch it pushes, because a pull request opened with the default GitHub token starts no workflow (see [Harness bump pull requests](./development.md#harness-bump-pull-requests)).

`promote.yml` runs every hour and on demand (**Actions → Promote → Run workflow**). It walks `develop`'s first-parent history from the newest commit down to `main`, takes the newest commit whose `ci.yml` push run completed with success, and fast-forwards `main` to it; a pending, failed, cancelled or missing run is skipped, and when no commit qualifies, it does nothing. Its job summary names the commit it promoted. GitHub may start scheduled runs late and disables them after 60 days without activity in the repository; the manual run covers both.

The repository settings that go with it:

- `develop` is the default branch; a ruleset on it requires `ci-ok` and blocks force pushes and deletion.
- A ruleset on `main` blocks force pushes, deletion and every update except by the deploy key whose private half is the `MAIN_DEPLOY_KEY` secret, used only by `promote.yml`.
- **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests** is on, for `harness-bumps.yml`.

## Test infrastructure

Tests start and own their containers; they never touch the dev stack.

| Piece | Container or port | Notes |
|---|---|---|
| Test Postgres | `spyria-test-postgres` on 127.0.0.1:5435 | On the `spyria-test-network` Docker network, where the test gateways reach it by name; the port is published on loopback only. In memory (tmpfs, 4 GB at most), WAL capped at 1 GB; recreated when its settings change. Integration tests create their own databases (`spyria_test_<id>`), cloned from a migrated template. |
| Test Dex | `spyria-test-dex` on 5557 | Config `apps/web/e2e/dex-test.yaml`, shared by integration and e2e, never the dev Dex. |
| Integration gateway | `spyria-test-gateway-integration` on 4880 | A Bifrost of its own, on its own database. |
| e2e gateway | `spyria-test-gateway-e2e` on 4881 | One for the whole e2e run. |
| e2e test server and app | server 3100, app 5190 | One database (`spyria_e2e_w<n>`) and one zero-cache (ports from 4900, 50 pairs) per worker instance, keyed by Playwright's `workerIndex`, so a worker that replaces a failed one never shares a database or ports with its predecessor. It runs with billing on (`SPYRIA_BILLING=stripe`, a fake Stripe) and every stack's app syncs through this zero-cache, so a synced plan counts in every e2e test; the seeded workspace has no plan, so nothing is limited until a test sets one. What billing off changes in sync is covered by the integration tests, whose shared app runs with billing off. |
| SSO-mode stack | server 3102, app 5191 | For sign-in tests in `sso` mode. |
| One-organization stack | server 3103, app 5192 | The `sso` stack serving one organization (`SPYRIA_ORGANIZATIONS=one`). |
| Fake MCP server | 3101 | Must be free when e2e starts. |

Both test gateways read model prices, context windows and deprecations from `packages/db/src/postgres/test-gateway-datasheet.json`, mounted into the container, instead of Bifrost's live datasheet, which changes upstream (it deprecated GPT-5 on 2026-12-11) and would make a test pass one day and fail the next. It holds the real datasheet's entries for the models the fake LLM lists, with no deprecations; add an entry when a test needs another model's datasheet prices.

An e2e run starts by stopping (SIGTERM) every process listening on its ports: the servers and apps above and every worker's zero-cache port. `lsof` lists them in batches of 50 ports, since it refuses more than 100 at once; when it cannot list them, nothing is stopped. The run then checks that every port is free and refuses to start, naming the processes holding a port, if one is not. Each server it starts must be the one answering on its port, so a leftover server from an earlier run can never stand in for it. Every signal the setup and teardown send is printed with its target processes (`[test stack] SIGTERM to …`), and both test servers log `test_server.started` with their parent process chain, `test_server.signal` for any SIGTERM, SIGINT or SIGHUP they receive, `test_server.listen_failed` when their port is taken, and `test_server.exit` (`sso_test_server.*` for the SSO server).

Playwright runs 3 workers by default; `WORKERS=<n>` changes it. The files that sign in through a provider run one at a time in their own project ([sign-in tests](#sign-in-tests)), because two provider sign-ins running at the same time make each other fail.

### Cleanup

Each run starts by removing what killed runs left behind: idle `spyria_test_<id>` and `spyria_e2e_w<n>` databases and inactive test replication slots in the test Postgres, and `spyria-test-<id>-*`, `spyria-test-e2e-*` and `spyria-test-certs-<id>` containers, volumes and networks older than 30 minutes. The reused fixtures stay: `spyria-test-postgres`, `spyria-test-dex`, the `spyria-test-gateway-*` containers and the `spyria-test-harnesses` volume. A zero-cache starts by stopping a leftover zero-cache on its ports (integration 4890–4891, e2e from 4900) and fails at once if another process still holds them. An e2e worker stops the leftover zero-cache on its ports before it recreates its database, the e2e run stops every worker's zero-cache when it starts and ends, and dropping a test database first ends the replication connections still reading it and drops its replication slots. After each step, `check:all` stops and logs any spyria-agent, stub agent or zero-cache of this checkout that the step left running, so e2e never starts beside integration leftovers.

## The fakes

No test calls a real LLM, identity provider, GitHub or npm. The fakes live in `apps/server/src/testing/`:

| File | Replaces |
|---|---|
| `fake-llm.ts` | Model providers. Each chat follows a script of model answers (text, tool calls, delays), served through the real relay and gateway. |
| `fake-mcp.ts` | An OAuth-protected MCP server, plus a shared tool server (`crm`) authenticated by a header secret. |
| `fake-github.ts` | GitHub's API, App installations and repositories; it enforces the token permissions GitHub would. |
| `harnesses.ts` | The npm registry (`startFakeNpmRegistry`) with stub harness packages, and the `spyria-test-harnesses` volume. |
| `spyria-agent-relay.ts` | A runtime host: fake runtimes driving a real spyria-agent process. |
| `telemetry.ts` | An OTLP collector, to check what the server exports. |
| `test-server.ts`, `sso-test-server.ts` | The e2e servers, with `/test/*` control endpoints. |
| `testing.ts` | Shared helpers. |

In `bun test`, always `await` an `expect(promise).rejects` or `.resolves` assertion: it returns a promise, and the test does not wait for one it was not given.

### Tools in tests

The e2e test server runs the fake MCP server on 3101 and registers it in the test gateway as `fake`, `GitHub`, `Slack`, `Notion` and `Linear`, completing each admin login automatically. A test picks the account the fake provider approves with the `fake_mcp_user` cookie, and `POST /_admin/expire?user=<user>` on the fake revokes that account's tokens. The integration harness does the same with `fake` on a random port.

### Runtimes in e2e

e2e tests run on one fake runtime host per worker database. The test server relays its runtimes to a real spyria-agent process driving `apps/agent/fixtures/stub-acp-agent.mjs` (Pi flavour), which runs each chat's fake LLM script through the real relay and gateway, running commands with `bash` and editing files in a temporary directory.

Timing is controlled by named holds, not sleeps:

- `fakeBootHold` keeps a fake runtime booting until the test releases it, so a "Starting…" state stays visible;
- `release(name)`, `reached(name)` and `heldCommand(name)` let a test hold a command or a step and release it when it is ready to assert;
- `agentScript(chatId, script)` replaces a chat's fake LLM script once a model call has used the previous one (the test server answers 409 after 30 seconds otherwise), so a test can switch to a fast script while a slow turn is starting.

## e2e conventions

The suite lives in `apps/web/e2e`, in segments that run in this order of dependency:

| Segment | Covers |
|---|---|
| `00-platform` | The gate: the stack itself works. |
| `01-access` | Sign-in and its screens, sessions, SSO, workspaces, the team, roles. |
| `02-chats` | Channels, messaging, threads, unread, organizing chats, the chat view, the sidebar, the side panel, search, keyboard shortcuts. |
| `03-sharing` | Chat members, chat permissions, fork, runtime from a thread. |
| `04-agent` | Conversation, steps, questions, delegation, models, errors, runtime lifecycle. |
| `05-machines` | Workspace hosts, a member's machine and its tools, harness install, machine sessions, the policy, where a chat runs. |
| `06-connectors` | The profile, LLM keys, the tools catalogue and members' tool connections, guest rights, the GitHub account. |
| `07-dev-mode` | GitHub setup, dev chats, the workspace panel, the dev panel's diff, branch actions, pull requests. |
| `08-admin` | Workspace settings, audit log, spend, budgets. |
| `09-phone` | The Playwright project `phone`, on a 360 px touch screen: the chat list as home, a chat, the agent's question, a tool approval, Stop, the + button and a chat's screens. |

Rules:

- One file per area, one `describe` per area, shared helpers in the segment's `fixtures.ts`.
- Every title is a user story: "As <role>, I …", for example "As a member, I create a project in the browser and the server stores it".
- Tags: spec tags of the form `@spec-<n>` group the tests of one feature, so `--grep @spec-<n>` runs them together; `@smoke` marks the critical path of each segment (`bun run test:e2e:smoke`); `@slow` marks tests that need long waits.
- In `04-agent`, questions, Stop, steps and streaming run once per harness (`[Pi]` on a Spyria runtime, `[Claude Code]` and `[Codex]` on the fake machine) through `forEachHarness` in `04-agent/fixtures.ts`.

### The platform gate

`00-platform` is the Playwright project `platform`, a dependency of the `sign-in` and `e2e` projects. It checks the stack, not a feature: a reset leaves only the seed, a project inserted through SQL shows up live, a browser mutation is stored by the server, an agent stream frame of a scripted turn arrives, and a model call through the gateway is recorded with its prompter and owner. When it fails, nothing else runs, and `e2e/platform-gate.ts` prints that the test stack is broken rather than a feature.

### Sign-in tests

Two sign-ins through the test provider at the same time make each other fail, so every file that signs in through a provider (`sso`, `team`, `sessions` and `workspaces` in `01-access`) is in the Playwright project `sign-in`, which runs its tests one at a time on a single worker while the `e2e` project runs the rest. Neither depends on the other: a failing sign-in test is one failure and the rest of the suite still runs. `bun run test:e2e` runs both projects.

## The looks

There are no screenshot baselines. Layout, keyboard, resize and colour rules a user relies on are e2e assertions in the segment of their area (bounding boxes, computed colours, focus); whether the result looks right is judged by the reviewer from the light and dark screenshots a UI pull request includes ([decision 0022](../decisions/0022-no-screenshot-baselines.md)).

## Docker tests

`bun run check:docker` builds the runtime image, checks its CA roots, then runs the docker tests with real containers:

| File | Proves |
|---|---|
| `apps/server/src/runtime-hosts/sandbox.docker.test.ts` | Runtime containers and their isolation. |
| `apps/server/src/runtime-hosts/personal-host.docker.test.ts` | A member's personal host. |
| `apps/server/src/runtime-hosts/harness-install.docker.test.ts` | Harness install from a registry (the fake npm registry with stub packages) into the volume, mounted read-only. |
| `apps/server/src/agent-bridge/machine-session.docker.test.ts` | A session on a member's machine. |
| `apps/server/src/agent-bridge/pi.docker.test.ts` | Pi in the real runtime image. |

## Load tests

`bun run load:websockets` measures the server's memory under many long-lived agent-stream sockets (`/api/stream`, which the web app opens per workspace). It serves the real app on a fresh database in the test Postgres, starting the Docker container when nothing answers on port 5435 (any Postgres 18 there with user `spyria` and password `spyria-test` works too). A second Bun process plays the browsers: each socket sends `auth`, then `subscribe` for a chat. For each size the script samples `process.memoryUsage()` and the `bun:jsc` heap after a full collection at four points: before opening, while the sockets are held, after streaming token frames to every chat through the agent bridge, and after closing. A discarded warm-up round comes first. A size passes when the heap returns to within 2 MiB (or 10% of what the sockets held) and the bridge has forgotten every viewer. The script exits non-zero when a size fails or the server logged an error.

Options: `--sockets 1000,5000,10000`, `--sockets-per-chat 1`, `--frames 20` (token frames per chat), `--hold-seconds 5`, `--warmup 500`, `--concurrency 200` (sockets opened at once). For example: `bun run load:websockets --sockets 10000 --sockets-per-chat 100`.

Measured in October 2026 with Bun 1.4.4 on Linux arm64 (8 cores, Postgres 18):

| Sockets | Chats | RSS before, held | RSS per socket | JS heap per socket | Token frames streamed | Viewers forgotten after close | Back to baseline |
|---|---|---|---|---|---|---|---|
| 1,000 | 1,000 | 99 → 109 MiB | 10 KiB | under 1 KiB | 20,000 in 0.2 s | 0.1 s | yes |
| 5,000 | 5,000 | 101 → 134 MiB | 6.7 KiB | 2.2 KiB | 100,000 in 0.8–1.9 s | 0.1–0.4 s | yes |
| 10,000 | 10,000 | 107 → 158 MiB | 5.2 KiB | 2.0 KiB | 200,000 in 2–12 s | 0.4–0.6 s | yes |
| 10,000 | 100 | 98 → 150 MiB | 5.3 KiB | 1.6 KiB | 200,000 in 1.0 s | 0.3 s | yes |
| 20,000 | 2,000 | 98 → 192 MiB | 4.8 KiB | 1.8 KiB | 400,000 in 2.3 s | 0.6 s | yes |

A held socket costs about 5 KiB of RSS. About 2 KiB of that is JavaScript: Hono's socket context with its two `URL`s, the connection's closures, and its viewer entries. The rest is Bun's native socket. Streaming raises RSS (send buffers and frame strings) until the next collection, and the heap returns to baseline after every size. With 1,000 sockets the per-socket numbers are mostly noise. Streaming times vary a lot on a shared machine. The first run found that closing a socket scanned every watched chat, so forgetting 10,000 closed sockets on 10,000 chats took 2.2 s and grew quadratically. It now takes 0.4 s. Runtime-host sockets (one per machine) are not part of this test.

## Chasing a failure

- A failed Playwright test keeps a screenshot and `error-context.md` in `apps/web/test-results`, plus these attachments: `postgres-activity` (the worker database's sessions with their wait events, blockers and transaction ages, its waiting locks, and its replication slots), `stack-state` (both test servers' health and last non-request log lines, Dex's last log lines, and the process table of zero-caches, servers and workers with their process groups), `pages` (per open page, popups included: its URL, an accessibility snapshot, its console with the Zero client at debug level, and its Zero state: how many stores it built, the zero-cache URL it used, and per workspace the queries still loading, the connection state, client ids and a timeline of connection changes, renewals and sign-outs) `server-requests` (the `/api/query` and `/api/mutate` lines of both test servers' logs since the test started) and `zero-cache-log` (the last 400 lines of the worker's zero-cache log, at `info` level unless `SPYRIA_ZERO_LOG_LEVEL` says otherwise).
- Traces are off by default, because recording one per test makes the suite noticeably slower. Add one when chasing a failure: `bun run test:e2e -- e2e/04-agent --trace retain-on-failure`.
- Run one segment or one file to iterate quickly; the platform gate still runs first.
- If only the platform gate fails, look at the stack (database, zero-cache, gateway, ports) before any feature.
- Read `.check/last-check-all.log` for the full output of the last `check:all`.

## Manual checks

Some behaviour needs real accounts and cannot run in CI. Run these by hand when you change the related code.

### Model routing with a real key

With a real Anthropic key, prompt a new AI chat and check that `routing_decisions.classifier_output` is filled (the gateway translating `response_format: json_schema` for Anthropic). If it stays empty, every session runs on the prompter's best reachable medium model.

### Real GitHub and Notion tools

Set both tool servers up (see [Development](./development.md#tools-mcp-servers-in-development)), connect them in your profile, then in an AI chat with a real key ask the agent to list your GitHub repositories and to search your Notion workspace. The chat shows "Used <tool> (GitHub)" and "Used <tool> (Notion)" steps.

### Claude Code on a subscription

- After `spyria-host login claude-code`, a real turn in an AI chat that runs on **Local · Claude Code** answers on the subscription.
- Ask the agent to print `~/.claude/.credentials.json`: the stored step shows `[redacted]`, and searching the chat's events in Postgres for `sk-ant-` finds nothing.
- The session keeps working after the token expires and refreshes, and after its runtime is removed (the sign-in survives in the `<deployment>-cred-claude-code` volume).
- VS Code's "Dev Containers: Attach to Running Container" opens the runtime.

### Codex on a ChatGPT plan

- `spyria-host login codex` completes with the device code (note whether ChatGPT asked to enable device code sign-in); `auth.json` in the `<deployment>-cred-codex` volume is `0600` with `auth_mode: "chatgpt"`.
- Check the refresh token's shape without printing values: `jq '.tokens | map_values(.[0:6] + "…" + (length|tostring))' auth.json`. `id_token` and `access_token` start with `eyJ`; if `refresh_token` has a stable prefix, add it to the redaction formats in `apps/host/src/personal.ts`.
- A real turn in an AI chat that runs on **Local · Codex** answers on the plan's default model (the model shows in the stored events).
- Two Codex sessions started at the same moment both answer, and neither is signed out (the refresh token rotates at every session start).
- Ask the agent to print `~/.codex/auth.json`: the stored step shows `[redacted]`, and searching the chat's events in Postgres for `eyJ` (and the refresh token's prefix) finds nothing.
- Stop a Codex turn mid-command, then send a prompt that refers to the earlier one: the answer uses that context.
