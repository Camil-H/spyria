# Development

This guide takes you from a fresh clone to a running Spyria on your machine: the web app, the server, the sync layer, the model gateway and, when you need agents, a runtime host. It also lists the commands you use every day and where to start reading the code. For the test suites, see [Testing](./testing.md); for a production deployment, see [Install on your own machine](./install.md).

## Prerequisites

| Tool | Version | Why |
|---|---|---|
| Bun | 1.5.0 | Runs the server, the scripts and the tests. It is the version of the Dockerfiles: `agent:build` compiles spyria-agent with it and the docker tests run on it. |
| Node | 24 | zero-cache and Vite run on it (`engines` in `package.json` allows `>=24 <25`). |
| Docker | with Compose | Runs the dev stack (Postgres, Dex, zero-cache, the gateway) and, later, runtimes. |

The dev stack is the Compose project in `infra/docker-compose.yml`. Its containers are named `spyria-*`:

| Service | Container | Port |
|---|---|---|
| Postgres 18 | `spyria-postgres` | 127.0.0.1:5434 |
| Dex (dev identity provider) | `spyria-dex` | 127.0.0.1:5556 |
| zero-cache (profile `zero`) | `spyria-zero-cache` | 127.0.0.1:4848 |
| Model gateway, Bifrost (profile `gateway`) | `spyria-gateway` | 127.0.0.1:8180 |

Tests never use this stack: they start their own containers, named `spyria-test-*` (see [Testing](./testing.md#test-infrastructure)).

## First run

```sh
bun install
bun run db:migrate    # starts Postgres and Dex if needed, then applies the migrations
bun run db:seed       # seeds the demo data; skips when the data is already there
bun run dev           # adds zero-cache and the gateway, then the server on 3000 and the app on http://localhost:5173
```

Migrate before the first `bun run dev`: zero-cache replicates through the `spyria_zero` publication that the migrations create, and it cannot start without it.

## Signing in locally

In development the app signs in through Dex in a popup, so allow popups for `localhost:5173`. The Dex users (`infra/dex.yaml`) all have the password `password`:

| User | What you see |
|---|---|
| `alice@example.com` | Admin of the Acme and Globex workspaces |
| `bob@example.com` | Member of Acme |
| `nina@example.com` | No membership: the screen that says no workspace opens for this account |

Dex remembers the sign-in for a day of inactivity, up to a week, so the next popups close without asking. In **Workspace settings › Single sign-on**, the card says sign-in uses the deployment's Dex instead. To sign in as another user, untick **Remember me** at sign-in, or use a private window.

The seed adds no model API key. To prompt an agent, add a real provider key (OpenAI, Anthropic, Mistral or another provider the gateway supports) in Profile. The fake LLM in `apps/server/src/testing/fake-llm.ts` is mounted by the test servers only.

## Settings and `.env.dev`

The server refuses to start without `SPYRIA_TOKEN_SECRET`, `SPYRIA_SECRETS_KEY`, `SPYRIA_OIDC_ISSUER`, `SPYRIA_OIDC_CLIENT_ID`, `SPYRIA_OIDC_REDIRECT_URI`, `SPYRIA_APP_ORIGIN`, `SPYRIA_GATEWAY_URL`, `SPYRIA_GATEWAY_ADMIN_USER` and `SPYRIA_GATEWAY_ADMIN_PASSWORD`. `bun run dev` sets a dev value for each one (a random token secret per start, and a fixed secrets key so runtimes keep working across restarts), so nothing is needed to get going.

Every setting is listed with its dev default and a comment in `.env.example`. To change one, copy it to `.env.dev`: `bun run dev` and `bun run operator` read that file. Production reads the `.env` of its install folder instead (see [settings](./install.md#settings)). Both files are git-ignored.

## The model gateway in development

`bun run dev` starts `spyria-gateway` (Bifrost, pinned by digest, configured by `deploy/bifrost.json`, shared with production) on `127.0.0.1:8180`. On its first start, the one-shot `spyria-gateway-database` container creates a `bifrost` role and database on `spyria-postgres`, outside Spyria's migrations. The gateway's own data lives in the `spyria-gateway-data` volume.

Members' API keys are stored in the gateway only; Spyria keeps a reference and the last 4 characters. The gateway's dev secrets come from `SPYRIA_GATEWAY_ENCRYPTION_KEY`, `SPYRIA_GATEWAY_SETUP_TOKEN`, `SPYRIA_GATEWAY_ADMIN_USER`, `SPYRIA_GATEWAY_ADMIN_PASSWORD` and `SPYRIA_GATEWAY_DB_PASSWORD`, with dev defaults in `infra/docker-compose.yml`. The encryption key can never change without wiping the gateway's database, because every stored key is encrypted with it.

## Tools (MCP servers) in development

An admin adds tool servers to the workspace's catalogue in Workspace settings > MCP tools, and members connect those they sign in to in Profile > MCP connections. The agent of an AI chat calls them through the runtime host's relay (`/mcp`, apart from Spyria's own tools on `/mcp/spyria`) and the gateway, as the member who prompted. A member's OAuth token stays in the gateway, against the member's virtual key in that workspace, which Spyria creates when the member first needs tools, with or without an LLM key; Spyria stores only which server they signed in to and a status, which it checks against the gateway when the member opens their profile. The dev data seeds no tool server, since none would have a gateway client behind it. To try one, add Notion (`https://mcp.notion.com/mcp`, each member signs in): Spyria registers itself with Notion's MCP server under its own name and hands that client to the gateway, and you sign in once with your own account so it can list the tools, then connect your own account from its card once your role has its tools.

The OAuth redirect goes through Spyria's origin: the gateway's external client URL is `SPYRIA_GATEWAY_OAUTH_BASE` (default `http://localhost:5173/gateway-oauth`, which Vite proxies to the server). The server registers Spyria with each provider for that same address, reading `SPYRIA_GATEWAY_OAUTH_BASE` too and `<SPYRIA_APP_ORIGIN>/gateway-oauth` without it. After changing it, restart the server, recreate the gateway and add the servers members sign in to again:

```sh
docker compose -f infra/docker-compose.yml --profile gateway up -d --force-recreate gateway
```

Disconnecting a tool in the profile deletes the gateway's token only. The gateway keeps the provider's token encrypted and never returns it, and it calls no revocation endpoint, so Spyria cannot revoke the grant upstream; after a disconnect the profile tells the member to remove it at the provider (GitHub Settings > Applications, Notion > Connections).

## Day to day

```sh
bun run dev                                  # stack, server and app
bun run db:migrate                           # after pulling new migrations
bun run db:reset                             # wipe the data and seed again
bun run db:rebuild-messages [--chat <id>]    # rebuild the messages projection from the events
bun run jobs:failed                          # list dead jobs with their last error
bun run jobs:retry <id>|--all                # requeue dead jobs with their attempts reset
bun run stack:down                           # stop the containers, the gateway included; data stays in the volumes
```

After a migration that changes what zero-cache replicates (a table added to or removed from the publication), restart zero-cache so it picks up the new publication: `docker restart spyria-zero-cache`.

When you change the database schema, generate the migration with Drizzle Kit and regenerate the Zero schema:

```sh
bun run --cwd packages/db generate
bun run db:generate-zero
```

Check a generated migration by hand, and never edit a migration that has shipped.

## Operator commands

`bun run operator <command>` runs `apps/server/src/operator-cli.ts` against the database and gateway in `.env.dev` (or the environment). The short scripts above are aliases of it.

| Command | Alias | What it does |
|---|---|---|
| `rebuild-messages [--chat <id>]` | `db:rebuild-messages` | Rebuilds the messages projection from the event store. |
| `failed-jobs` | `jobs:failed` | Lists jobs that exhausted their attempts, with the last error. |
| `retry-jobs <id>\|--all` | `jobs:retry` | Requeues failed jobs with their attempts reset. |
| `setup-link` | none | Prints the setup link that creates the first workspace (`<origin>/?setup=<SPYRIA_SETUP_TOKEN>`); refused once a workspace exists. |
| `has-workspace` | none | Prints `yes` once a workspace exists and `no` before; `spyria setup --host` asks for a pairing command when it prints `yes`. |

## Running agents locally: a runtime host

Agents run in runtimes (containers of Spyria's runtime image with spyria-agent) on runtime hosts: any machine with Docker running the host program `spyria-host`, which dials out to Spyria. For the concepts, see [Machines](../features/machines.md).

### Build the runtime image

In development nothing is pulled: hosts run the image built here, by its content ID (a published deployment pulls `spyria-agent` by digest instead, see [install on your own machine](./install.md)). Build Spyria's runtime image before the first runtime:

```sh
bun run agent:build          # compile spyria-agent and build the image; cached by Docker
bun run agent:versions       # pinned versus latest on npm, per tool
bun run agent:bump           # pin the latest of every tool, then rebuild if one changed
bun run agent:bump <tool>    # only one of claude-code | claude-agent-acp | codex | codex-acp | pi | playwright
```

The image (`apps/agent`) holds spyria-agent with Pi, node and npm, git, ripgrep and poppler-utils (`pdftotext`, `pdftoppm`, for agents reading attached PDFs), and playwright-core with Chromium, the system libraries it needs and Xvfb, for `take_screenshot` and for each member's browser, which runs the same image in a container of its own with `apps/agent/browser/browser.mjs` as its entry point. Pi is pinned in `apps/agent/pi/package.json` and playwright-core in `apps/agent/browser/package.json`, each with its `package-lock.json` and installed with `npm ci`; `agent:bump pi` and `agent:bump playwright` regenerate those lockfiles. The image build also installs Chromium next to playwright-core (about 350 MB), so a runtime takes screenshots and a member's browser starts without downloading anything.

Claude Code, Codex and their ACP adapters are never in the image. They are pinned in `apps/host/src/harnesses.json`, and a member's `spyria-host` installs them on that machine on first use (at `login`, or when a session starts, the chat showing "Installing Claude Code…") into the `spyria-harnesses` volume, one folder per pinned set, mounted read-only into the sessions. The pinned packages install at their exact versions, but npm has no lockfile for their dependencies, so the install takes only dependency versions published at least 12 hours earlier (npm's `min-release-age`): a version npm has not finished serving, or a malicious release caught within hours, never installs. The pins are exempt, and so are the packages listed in a harness's `exactDependencies`, which a pinned package depends on at an exact version (Claude Code's adapter pins `@anthropic-ai/claude-agent-sdk`). Each exempt package's platform packages (`<name>-*`, such as `@anthropic-ai/claude-code-linux-x64`) are exempt too: npm skips an optional dependency it cannot resolve without failing, so a platform binary published minutes after its package would otherwise leave the harness installed without its program. When a pinned package starts depending on another package at an exact version that ships platform binaries, add that package to `exactDependencies`; list only scoped names, since `<name>-*` of an unscoped name would exempt packages of any publisher. The image build fails if its npm is older than 11.17, which silently ignores `min-release-age-exclude`. `SPYRIA_HARNESS_REGISTRY` points the install at another npm registry.

`agent:build` writes the image's content ID to `apps/agent/image-id`. The server reads it at start (or `SPYRIA_AGENT_IMAGE` when set), so restart the server after a rebuild; the new image applies to new runtimes. Without a built image, a prompt answers `Spyria's runtime image is not built: run bun run agent:build`.

The build also:

- fails when a package in the image has a license outside the allowlist in `scripts/check-licenses.ts`;
- fills the test-only volume `spyria-test-harnesses` with the pinned harnesses, for the docker tests;
- removes the image it replaces unless a container still uses it, then prunes Docker's build cache down to 10 GB (see [Operations](./operations.md)).

### Build and pair the host

```sh
docker build -t spyria-host apps/host
```

Signed in as a workspace admin (Alice), open the workspace menu > Workspace settings > Runtimes > Add runtime host, give it a name and copy the command. Run it in the repository root: when the app's origin is `localhost`, the script it runs builds the `spyria-host` image itself, replaces `localhost` with `host.docker.internal` (a container cannot reach the machine's `localhost`) and maps that name to the host gateway. It detects rootless Docker and mounts the right socket, and on macOS it adds group `0` for the Docker socket. The row turns Online within seconds.

With a host online, a prompt in an AI chat starts that chat's runtime and Pi answers. Runtimes call the model through their host: `spyria-host` relays `/v1/*` (at `http://spyria-gateway-relay:4000/v1` on the runtime's network) to Spyria, which runs each call on the prompting member's key in the gateway.

Each runtime gets its own Docker network (`spyria-rt-<id>-net`), which `spyria-host` joins, so runtimes on one host cannot reach each other where Docker's isolation rules apply (Docker Engine on Linux; OrbStack, for example, accepts traffic between Docker networks).

To run the host as a process instead of a container, against the local Docker:

```sh
SPYRIA_HOST_STATE_DIR=.spyria-host bun apps/host/src/main.ts http://localhost:5173/h/<code>
```

When you are done, remove the host in Workspace settings with **Also delete its runtimes and the files in them** ticked, then remove the host itself:

```sh
docker rm -f spyria-host
docker volume rm spyria-host
```

A removed host stops its runtimes, or deletes them when that box is ticked, then stops for good: it turns off its container's restart policy on the refusal, so `--restart unless-stopped` does not restart it in a loop. See [Removing a runtime host](./operations.md#removing-a-runtime-host).

### Deployment names

Every Docker object Spyria names comes from `SPYRIA_DEPLOYMENT` (default `spyria`). Another deployment on the same Docker daemon, such as `spyria-prod`, uses the image, container and state volume `spyria-prod-host`, runtimes `spyria-prod-rt-*`, sign-ins `spyria-prod-cred-*` and harnesses `spyria-prod-harnesses`, and its Add host and sign-in commands carry these names. Neither host ever sees the other's runtimes. See [several deployments on one machine](./operations.md#several-deployments-on-one-machine).

### Claude Code and Codex on your own machine

A personal machine (Profile > My machine > Add my machine) runs the same host program with `--personal`. Sign-in, harness install and the workspace policy are described in [Machines](../features/machines.md).

### Harness bump pull requests

Every Monday, and on demand (**Actions → Harness bumps → Run workflow**), `.github/workflows/harness-bumps.yml` runs `scripts/bump-harnesses.ts --pull-requests`. Without the flag the script only prints what it would bump. It compares the pins on `develop` with the latest stable versions on npm, ignoring pre-releases and any version above npm's `latest` tag. The harnesses it checks:

- Claude Code: `@anthropic-ai/claude-code` and `@agentclientprotocol/claude-agent-acp`, in `apps/host/src/harnesses.json`.
- Codex: `@openai/codex` and `@agentclientprotocol/codex-acp`, in the same file.
- Pi: `@earendil-works/pi-coding-agent`, in `apps/agent/pi/package.json`, with its `package-lock.json` regenerated by npm.

It uses only the default GitHub token, with no API key and no model call. It opens one pull request per harness with a newer version, from branch `deps/harness-<name>` against `develop`, bumping the program and its adapter together. When that pull request is still open, a later run merges `develop` into its branch, so its CI tests the bump with the latest `develop`, and pins the latest versions in the same commit. That run also updates the title and description instead of opening another one. Conflicts in the pin files take `develop`'s side before the new pins are written. A conflict in any other file fails the run for that harness, by name, and leaves the branch for you to merge by hand. When every pin is already on the latest version, nothing is opened, and a bump pull request still open for that harness is closed.

To read and merge one:

1. The title gives the program's move (`build: Claude Code 2.1.296 → 2.1.310`), or the adapter's when only the adapter moved. The description lists each package from its old version to its new one, with a link to every release in between: read them for removed flags, changed sign-in, or ACP changes.
2. A pull request opened with the default token starts no workflow, so the bump workflow starts `ci.yml` on the branch itself. The pins sit in `apps/host` and `apps/agent`, so the run includes `check:docker`, which installs the new harnesses and runs the docker tests against them. Its checks show on the pull request like any other run. If one fails, fix the code on the same branch.
3. Work through the description's checklist by hand: on one machine, sign in with a real subscription, then send one real prompt to the harness (for Pi, rebuild the image and use a real API key). See [Manual checks](./testing.md#manual-checks).
4. Merge it yourself. Nothing merges automatically. Closing it without merging does not skip that version: the next run opens it again, so fix what breaks instead.

### Pinned versions

Every npm dependency is pinned to an exact version (`bunfig.toml` sets `install.exact`, so `bun add` writes one too), and every container image to an exact version and its digest (`postgres:18.7@sha256:…`), in the Dockerfiles, both Compose files, the OpenTofu settings and the docker tests alike. A build of the same commit is then the same build, and a version only changes in a pull request that CI tested. Peer dependencies and `engines` keep their ranges.

### Host dependencies and lockfiles

The host image installs exactly `apps/host/bun.lock`. After changing a host dependency:

1. run `bun install` at the root;
2. regenerate `apps/host/bun.lock` from a copy of `apps/host/package.json` and the root `bun.lock` in a temporary folder (`bun install --lockfile-only`), keeping the root's versions;
3. run `bun run check:locks`, which fails while the host lock disagrees with its manifest or resolves a package the root lock does not, and while Pi's `package-lock.json` disagrees with its manifest.

## Production images from a clone

Runs the production Compose file with images built on the machine, for your own build or a fork. Copy `.env.example` to `.env.prod` and fill every key marked `[prod]`: Compose reads only those, and refuses to start without `SPYRIA_VERSION`, `SPYRIA_GATEWAY_ENCRYPTION_KEY`, `SPYRIA_UPDATER_TOKEN`, `SPYRIA_INSTALL_FOLDER` and `SPYRIA_INSTALL_USER`. Give each secret letters and digits only (the Postgres password goes into a URL), for example `openssl rand -hex 32`, and the deployment a [name](./operations.md#several-deployments-on-one-machine) of its own: the default `spyria` is the development stack's. The server's [start checks](./troubleshooting.md#the-server-keeps-restarting) list what it refuses.

```sh
bun install && bun run agent:build
docker compose --env-file .env.prod -f deploy/compose.prod.yml -f deploy/compose.build.yml up -d --build
```

- `deploy/compose.build.yml` builds the server and host images and mounts the runtime image's content ID from `apps/agent/image-id` (written by `bun run agent:build`).
- Hosts then accept only that content ID: every host needs the same local build.
- `SPYRIA_VERSION` is still required; any value works.
- Every runtime host on another machine needs both images: `docker build -t <deployment>-host apps/host` from the same version, and the runtime image with the exact content ID in `apps/agent/image-id`. A rebuild may change the ID; `docker save <image id> | ssh <machine> docker load` keeps it (same CPU architecture only).

## Project layout

| Path | Holds |
|---|---|
| `apps/server` | The Bun and Hono server: auth, HTTP API, Zero mutators, the job worker, the host WebSocket, the model and tool relays. Composition in `apps/server/src/index.ts`. |
| `apps/web` | The React app (Vite). Composition in `apps/web/src/app/factory.ts`. e2e tests in `apps/web/e2e`. |
| `apps/host` | `spyria-host`, the runtime host program. Imports nothing from `@spyria/*`. |
| `apps/agent` | spyria-agent and the runtime image (Pi pinned in `apps/agent/pi`, playwright-core in `apps/agent/browser`). Imports nothing from `@spyria/*`. |
| `packages/conversation` | Chats, messages, the event store, agent turns, sharing, delegation, git actions. |
| `packages/workspace` | Workspaces, projects, chat organization, members and invites, workspace and chat roles. |
| `packages/profile` | A member's profile: LLM keys, tool connections. |
| `packages/runtime` | Runtime hosts, member machines, runtimes and their lifecycle. |
| `packages/panel` | The right panel of a chat: files, changes, commits, browser, usage, members, connected tools. |
| `packages/usage` | Usage metering, spend, budgets and the audit log. |
| `packages/onboarding` | The setup checklist: which tasks a member sees, what is done or skipped. |
| `packages/kernel`, `packages/db`, `packages/ui`, `packages/session` | The shared layer: kernel types and logging, the database client and Zero schema, UI components, the signed-in member. |
| `infra/` | The dev stack: `docker-compose.yml`, `dex.yaml`. |
| `deploy/` | Production: `compose.prod.yml` (published images), `compose.build.yml` (the override that builds from this clone), `bifrost.json` (the gateway's configuration, shared with the dev stack). |
| `scripts/` | Checks and tooling: `check-all.ts`, `check-related.ts`, `check-bundle.ts`, `check-locks.ts`, `check-licenses.ts`, `agent-image.ts`, `smoke-prod.ts`, `check-tofu.ts`. |

## Where to start reading

1. [`AGENTS.md`](../../AGENTS.md) at the repository root: the rules every change follows, the layers of a context and the checks before a pull request.
2. [Architecture overview](../architecture/overview.md): the pieces and the life of an agent turn.
3. [Contexts](../architecture/contexts.md): what each package owns and how contexts talk.
4. `apps/server/src/index.ts` and `apps/web/src/app/factory.ts`: where everything is wired together.
