# Operations

Day-2 tasks once a deployment runs. Commands use `spyria compose <arguments>`, which runs Docker Compose on the install folder (`~/spyria` by default, or `--folder`).

## Health

```sh
curl 127.0.0.1:3300/health
spyria compose ps
```

- `GET /health/live` checks only the process and the database. Point restarts and load balancers at it (the cloud modules do): zero-cache rebuilding or the gateway restarting is no reason to restart the server.
- Every long-running service has a Compose healthcheck and restarts `unless-stopped`. Postgres uses `pg_isready`, zero-cache `/keepalive`, the server and gateway `/health`, the host `spyria-host health` (its model relay answers), plus the optional tunnel.

## Logs

```sh
spyria compose logs -f server    # or host
```

- The server, `spyria-host` and `spyria-agent` write one JSON line per event on stdout (OpenTelemetry's log model).
- Filter on `event.name`, for example `http.request`, `job.run` or `gen_ai.call`.
- Follow a request across services with `trace_id`.
- Errors have `ERROR` severity, with the error type and stack trace.
- Recurring jobs (sweeps, usage sync) log only retries and failures; successful runs show only as trace spans.
- When a Claude Code or Codex process dies, `spyria-agent` logs its last line of output, redacted like all agent output.
- Logs are not sampled.

## Traces

Tracing is opt-in.

- To export traces and logs over OTLP/HTTP, set `OTEL_EXPORTER_OTLP_ENDPOINT` in `.env`, plus `OTEL_EXPORTER_OTLP_HEADERS` if your collector needs a token.
- Without it, nothing leaves the machine; logs still go to stdout.
- The host passes the endpoint to its runtimes, so a turn is one trace: HTTP request, job, host, agent, each model call.
- 10% of new traces are sampled (`OTEL_TRACES_SAMPLER=parentbased_traceidratio`, `OTEL_TRACES_SAMPLER_ARG=0.1`); child spans follow their parent. Set both in `.env` to change it.

Good to know:
- The gateway exports no spans (Bifrost's tracing plugin writes full prompts and answers into them). A trace ends at the server's model call span: model, token counts, gateway request id.

## Shutdown

- On `SIGTERM` or `SIGINT` the server stops accepting requests, lets running jobs finish, closes host connections and the database, and exits within 25 seconds.
- Compose gives the server and the host 30 seconds before killing them.
- Agent turns resume when the server starts again.

## Creating workspaces

Until the first workspace exists, only the setup link creates one. To print it again:

```sh
spyria setup-link
```

It is refused once a workspace exists. An instance serving one organization (`SPYRIA_ORGANIZATIONS=one`, the default of a first setup) holds no other workspace, and `spyria workspace-link` refuses to print a link ([decision 0049](../decisions/0049-one-organization-or-several.md)). To serve several, run `spyria setup --organizations several` (or `--cloud ... --organizations several`); the way back is refused while the instance holds more than one workspace, deleted ones included until they are erased, and the server then refuses to start and names the setting. An instance set up before this setting existed serves several.

Serving several, each later workspace needs a workspace link, which creates one workspace, once, within 7 days ([decision 0048](../decisions/0048-workspaces-created-by-operator-link.md)):

```sh
spyria workspace-link --note 'Umbrella Corp'   # on this machine; the note says whom it is for
spyria workspace-link --cloud aws              # or azure, gcp, from the folder of its setup
spyria workspace-link --list                   # pending, used, revoked and expired links
spyria workspace-link --revoke '<link>'        # before it is used
```

The link is signed with `SPYRIA_TOKEN_SECRET`: changing that secret voids every unused link. Spyria records each link, with its note, when it is printed, so it must be running ([decision 0050](../decisions/0050-operator-view-and-offboarding.md)).

With billing on, the sign-in screen also offers **Create a free workspace** to anyone with an account of the instance (Google, Microsoft or the instance's single sign-on), once its first workspace exists. Someone who signs in before having a workspace is told no workspace has invited their address yet, and offered **Create a free workspace** or **Sign in with another account**. The workspace starts on Starter; its Admin can then make the organization's provider its way in. An address creates one free workspace: a second is refused while the first is on Starter, and allowed once that one is on Team or Enterprise, or erased; the refusal offers to open the one it has. A workspace created from a link is not counted ([decision 0053](../decisions/0053-plans-and-billing.md#self-serve-workspaces)).

Link to sign-up from your own site with `https://<hostname>/start`, which opens the creation of a free workspace directly (someone already signed in is first offered their workspace, and creates another only on request), or `https://<hostname>/start?plan=team`, which creates it on Starter too and then opens **Workspace settings › Plan and billing** with the Team plan to upgrade to. With `SPYRIA_TERMS_URL` and `SPYRIA_PRIVACY_URL` set ([install guide](install.md#settings)), the creator must accept both, and the instance records who accepted which URLs for which workspace, and when. Each address may create 3 free workspaces a day, and the instance 500; beyond that, creations are refused until the next day, and the server logs `workspace.free_workspaces_cap_reached` when the instance's cap is reached. Free sign-up needs a Google, Microsoft or OIDC account sign-in (`google_client_id`, `microsoft_client_id` or `oidc_issuer` and their secrets): with billing on and none configured, the server logs `workspace.free_sign_up_unavailable` as a warning at startup ([decision 0057](../decisions/0057-self-serve-sign-up.md)).

## Workspaces on this Spyria

To see who is on the instance:

```sh
spyria workspaces              # add --cloud aws, azure or gcp for a cloud install
```

It lists each workspace's id, name, creation date, how it was created (**First workspace**, **Workspace link** or **Self-serve**), member count, sign-in, plan, machine hours this month and claimed domains: metadata only, never what is in a workspace. Machine hours are the hours the runtime hosts Spyria created for the workspace ran since the first of the month (UTC) ([decision 0051](../decisions/0051-hosts-created-by-the-instance.md)); a server older than them shows `-`. Like `--list`, `workspace-remove`, `workspace-suspend`, `workspace-resume`, `workspace-plan` and `operator-log`, it signs its request with the key of `SPYRIA_TOKEN_SECRET`, and needs this machine's clock within five minutes of the server's.

To remove a client's workspace:

```sh
spyria workspace-remove <workspace id> [--archive <file>]
```

1. It asks you to type the workspace's name.
2. It closes the workspace, as an Admin's deletion does: its members are signed out and its runtimes stop.
3. It waits until runtimes that were still starting have been stopped too, up to six minutes after closing.
4. It exports the workspace (its members, chats, events and files) to `spyria-workspace-<id>-<date>.ndjson.gz` in the current folder, or to `--archive`, readable by you only. It checks every file against its SHA-256 hash and every kind of record against the server's count, and the archive ends with those counts.
5. It releases the workspace's claimed domains, so another workspace can claim them, and has the workspace erased through the same purge as [deleting a workspace](#deleting-a-workspace). The server does both only if the counts of the archive match the records it holds. It records the removal in the [operator log](#workspaces-on-this-spyria) with the archive's file name, size and SHA-256.

The export is a series of short requests, each retried a few times on its own when the connection or the server falters, so a dropped connection costs one request, not the whole download. If the export still fails, the workspace stays closed but nothing is erased and no domain is released: run the command again to retry the export. The archive holds the client's content: hand it to them, then delete it. Each request of these commands is signed for one use.

To keep a client out without letting them go, for an unpaid invoice or a legal hold:

```sh
spyria workspace-suspend <workspace id>     # asks you to type its name
spyria workspace-resume <workspace id>
```

Suspending signs out the workspace's members and lets nobody sign in to it: a member is told it is suspended and that nothing in it is erased. It stops its runtimes, which keep their files, and the runtime hosts Spyria created for it, which keep their disks, so they record no machine hours. Its queued work (prompts, sweeps, syncs) waits. Its claimed domains stay claimed. Resuming lets its members sign in again, runs the work that waited, and starts again the created hosts set to **Keep it on**; the others start when a prompt needs them, as usual. A suspended workspace can still be removed. `spyria workspaces` marks it `(suspended)` ([decision 0052](../decisions/0052-workspace-suspension-and-operator-log.md)).

To set the plan of a workspace, for example for an Enterprise client ([decision 0053](../decisions/0053-plans-and-billing.md)):

```sh
spyria workspace-plan <workspace id> starter|team|enterprise
spyria workspace-plan <workspace id> enterprise --runtime-hours 400,100,20
```

For Enterprise, `--runtime-hours` gives the hours of small, medium and large runtime hosts included each month; without it, Enterprise has no cap. Setting the plan of a workspace whose subscription ended unties it from that subscription, so a late event about it changes nothing; a live subscription stays tied to the workspace and Stripe keeps billing it until you cancel it there. A workspace that existed before billing was turned on lists as `Grandfathered`: it keeps every feature with no limit and no charge until you set its plan. Each plan set is recorded in the operator log. With billing on, a workspace on Starter is held to its limits: up to 5 members, pending member invites included, no external guests, up to 5 tool servers, the built-in roles only, and no runtime host it adds, creates or pairs, so its agents run on its members' own machines. On Starter and Team, exporting the audit log, choosing how long audit records are kept, and the sites allowed and blocked in **Workspace settings › Browser** are Enterprise features: lists saved before stay in force and can be shortened, but take no new address, and a retention saved before can be made longer or forever, but not shorter. The first workspace, yours, created from the setup link, starts on Enterprise with no cap and keeps this machine's host; workspaces from a workspace link or **Create a free workspace** start on Starter. Each limit refuses only what would be added: a workspace already over it keeps its members, tool servers, custom roles and hosts, but gets nothing more, and its admins and invitees are told it is the free plan. Billing is off unless you turn it on with `spyria setup --billing stripe` (or the OpenTofu variable `billing`, see the Billing section of the [install guide](install.md)); with it off, a plan you set is recorded and listed but changes nothing in the workspace. With billing on, a Team workspace whose payment fails, or whose subscription is canceled, falls to Starter: 72 hours after the first failure if still unpaid, or when the cancellation arrives.

To see what was done to workspaces, for example to prove that a client was offboarded:

```sh
spyria operator-log
```

It lists each time a workspace was closed, exported, removed, suspended, turned back on or given a plan with these commands, each free workspace created by sign-up, and each time any workspace was erased, including one an Admin deleted: the time (UTC), the workspace's id and name and, for a removal, the archive's file name, size and SHA-256, the plan set, or the address that signed up and whether it came from `/start?plan=team`. The log stays on the instance after the workspace is erased, and nothing changes or deletes its rows.

## Account providers

The Google, Microsoft and OIDC apps people sign in with are deployment settings. To add one or replace a client id or secret (for example when a secret expires):

- **Install on your own machine:** run `spyria setup` again. An empty answer keeps a saved app; `-` removes it ([external guests](./install.md#external-guests)).
- **Cloud with `spyria setup --cloud`:** set the app in `terraform.tfvars` and run setup again ([AWS](./cloud-aws.md#external-guests), [Azure](./cloud-azure.md#external-guests), [Google Cloud](./cloud-gcp.md#external-guests)).

The server reads them when it restarts.

Good to know:
- While a workspace enforces SSO through the deployment's Google or Microsoft app, the server refuses to start without that app's settings, and names the provider. Set them again rather than removing them.

## Email

Spyria sends email only when `SPYRIA_SMTP_URL` and `SPYRIA_MAIL_FROM` are set: it emails a sign-in code to external guests. To set, change or remove them, run `spyria setup` again (answer `-` to the from address to remove them) or set `smtp_url` and `mail_from` in `terraform.tfvars` on a cloud and run setup again. The server reads them when it restarts.

## Jobs

Background work (starting and stopping runtimes, agent turns, sweeps, usage sync) runs from a job queue in Postgres. The operator CLI is in the server image:

```sh
spyria compose exec server bun apps/server/src/operator-cli.ts failed-jobs
spyria compose exec server bun apps/server/src/operator-cli.ts retry-jobs <job id>
spyria compose exec server bun apps/server/src/operator-cli.ts retry-jobs --all
spyria compose exec server bun apps/server/src/operator-cli.ts rebuild-messages [--chat <chat id>]
```

- `failed-jobs` lists failed jobs: workspace, type, attempts, last error, when it failed.
- `retry-jobs` requeues them with attempts reset. A dead sweep whose next run is already queued, or superseded by a later failure of the same sweep, is dropped instead.
- `rebuild-messages` rebuilds the messages projection from the append-only event store, for one chat or all.
- `workspace:restore` and `workspace:purge` restore a deleted workspace or erase it before its seven days are over ([deleting a workspace](#deleting-a-workspace)).
- `workspace:stop-sso <workspace id>` stops a workspace enforcing its own SSO when that provider no longer signs anyone in, and releases its claimed domains, so its members sign in with their own accounts.
- In development: `bun run jobs:failed`, `bun run jobs:retry`, `bun run db:rebuild-messages` (read `.env.dev`).

Retries:
- A job gets up to 5 attempts in all, then is marked failed with its last error.
- Most jobs wait 1, 2, 3, then 4 seconds between attempts.
- Cleanup jobs wait 5 seconds, 25 seconds, 2 minutes, then 5 minutes, so a host offline for a few minutes does not fail them for good. These are, in every workspace: halting and erasing a workspace; stopping, removing and discarding runtimes; syncing keys to the gateway; removing tool servers from it.

Good to know:
- Every workspace has its sweeps and usage sync scheduled within a minute of being created or restored. A dead one is rescheduled an hour after it failed.
- Some jobs run one at a time per subject, such as the check of a member's tool sign-ins: at most one waits behind the running one. A failed one ends, keeping its error, when a newer one already waits.
- A tool sign-in check whose last attempt cannot reach a tool server keeps the stored statuses and logs a `tool_connections.not_checked` warning instead of failing.

## Deleting a workspace

An Admin deletes a workspace from **Workspace settings**. Members lose access at once; seven days later a job erases it: it removes its runtimes through the hosts, its keys and tool servers from the gateway, then its rows. The operator removes a client's workspace with [`spyria workspace-remove`](#workspaces-on-this-spyria) instead, which closes it the same way and has it erased six minutes later, after exporting it.

To restore it, or erase it now, during those seven days:

```sh
spyria compose exec server bun apps/server/src/operator-cli.ts workspace:restore <workspace id>
spyria compose exec server bun apps/server/src/operator-cli.ts workspace:purge <workspace id> [--abandon-failed-cleanup]
```

Good to know:
- After deletion, nothing new starts for the workspace; runtimes still starting are removed a few minutes later. Hosts stay connected until the erase is done.
- If a cleanup job keeps failing (for example a host stays offline), the erase waits so no keys stay in the gateway. It logs `workspace.purge_blocked` and retries hourly; bring the host back and it goes through.
- With billing on, the erase also waits while Stripe refuses a report of the workspace's runtime hours (for example a meter archived in Stripe), so its subscriptions are not canceled before those hours are billed. It logs `billing.runtime_reports_refused`; fix the meter in Stripe and it goes through. A report whose answer from Stripe was lost is sent again for 23 hours, then logged as `billing.runtime_report_unconfirmed` instead of sent a third time: check that meter's events in Stripe for that workspace and day. `--abandon-failed-cleanup` erases anyway and leaves both subscriptions open in Stripe: cancel them there.
- `--abandon-failed-cleanup` erases anyway: it drops cleanup jobs that failed or await a retry after failing (not running ones, nor ones that never failed) and prints what is left behind.
- A restore is refused once the erase has started.
- The workspace's verified domains stay reserved until the erase: no other workspace can claim them, but they no longer route sign-ins or block invitations elsewhere. A restore brings them back as they were.
- Once the last workspace is erased, the setup link creates the next one.

## Database connections

Postgres allows 200 connections (`max_connections`). The stack uses at most about 100:

| Client | Connections | Setting |
|---|---|---|
| Server | 20 | `DATABASE_POOL_MAX` |
| zero-cache | 56 | upstream 20 plus its replication stream, CVR 30, change 5 (`ZERO_*_MAX_CONNS`) |
| Gateway | 20 | two stores of 10 in `deploy/bifrost.json` |
| Migrations | a few, one-off | |

zero-cache needs at least one connection per sync worker in each pool. On a machine with more than 20 cores, raise its pools and `max_connections` together.

## Write-ahead log

- zero-cache follows Postgres through a logical replication slot. While zero-cache is down, Postgres keeps the WAL it has not read.
- The production Compose file caps that at 10 GB (`max_slot_wal_keep_size`). Past it, Postgres drops the slot instead of filling its disk.
- zero-cache then resyncs its replica from scratch when it starts again (clients reload).

## Runtime hosts

How admins add hosts and what members see is in [Machines](../features/machines.md).

### The host command

**Add runtime host** (and **Add my machine** for a member) gives a one-line command, `curl -fsSL <origin>/host.sh | sh -s -- <code>`. It downloads the setup script from Spyria (`/host.sh`, the same for everyone, with no secret in it; **Read the script** opens it) and passes the single-use code as an argument, so fetching the script carries no secret. The script checks that Docker is running, then starts `spyria-host`:

- with all capabilities dropped, `no-new-privileges` and a read-only root filesystem;
- with its state volume `<deployment>-host`, which keeps the host's pairing token, so a restarted host stays paired;
- with the Docker socket, rootless or rooted, detected by the script;
- paired by the single-use code, which expires after 15 minutes.

Its steps run only once the whole script has downloaded, so a cut connection changes nothing. To add a host with a cloud `runtime-host` module instead, pass `<origin>/h/<code>` as its `claim_url`, with the code the command ends with. The update command runs the same script with `--update`: it replaces the container on the current image and keeps the state volume.

Published deployments run the host image of Spyria's version, `ghcr.io/<owner>/spyria-host:<version>`, pulled by Docker. When Spyria's origin is `localhost`, the script builds the host image itself and points the container at `host.docker.internal` ([development](./development.md#build-and-pair-the-host)).

### Runtime image

A host runs only the runtime image the server names:

- Published deployment: the `spyria-agent` image of the server's version, pulled by digest from the deployment's registry when the first runtime starts. Any other registry, name or tag is refused.
- Built from a clone: the local content ID that `bun run agent:build` wrote on the server's machine; each host must hold it ([production images from a clone](./development.md#production-images-from-a-clone)).
- Until then, a prompt answers "Spyria's runtime image is not built: run bun run agent:build" ([troubleshooting](./troubleshooting.md#a-prompt-says-the-runtime-image-is-missing)).

### Host memory

A host takes one runtime per GiB of memory above the first 2 GiB. When the host runs directly on a memory-limited container together with its Docker (LXC, sysbox, a Docker-in-Docker pod), that container's `memory.max` is the host's memory and its free memory what is left under it. A limit on the host's own container does not count: runtimes run beside it, not inside it.

### Many runtimes on one host

Each running runtime gets its own Docker bridge network. Docker's default address pools allow about 30 networks per daemon, so past about 25 runtimes at once new ones stop starting.

For more, set smaller pools in `/etc/docker/daemon.json` (4,096 networks) and restart Docker:

```json
{ "default-address-pools": [{ "base": "10.200.0.0/16", "size": 28 }] }
```

### Behind an outbound proxy

- Set `HTTPS_PROXY` (`HTTP_PROXY` for an `http://` origin) and `NO_PROXY` in the shell before running the host command; `curl` uses them to fetch the script, which passes them on.
- Only the connection to Spyria uses the proxy: not relayed runtime calls, not the host's health check. Runtimes get no proxy settings.

### Removing a runtime host

Removing a host in **Workspace settings › Runtimes** (or a member's machine in their profile) disconnects it and revokes its token: `spyria-host` logs "This host was removed", stops its runtimes, turns off its container's restart policy and stops. The runtime containers and volumes stay, unless **Also delete its runtimes and the files in them** is ticked: the host then deletes its runtime containers with their volumes and networks, its repository snapshots and package caches before it stops. A host that is offline does either when it next starts. The stopped host container and its state volume always stay. To clean up by hand, for the default deployment `spyria`:

```sh
docker rm -f spyria-host
docker rm -f $(docker ps -aq --filter label=spyria.managed=1 --filter name=^spyria-rt-)
docker volume rm $(docker volume ls -q --filter name=^spyria-rt-)
docker volume rm $(docker volume ls -q --filter name=^spyria-cache-)
docker volume rm $(docker volume ls -q --filter name=^spyria-snapshot-)
docker network rm $(docker network ls -q --filter label=spyria.managed=1 --filter name=^spyria-rt-)
docker volume rm spyria-host
```

- Runtime volumes hold the agents' files: delete them only when nothing in them is needed. A removal that deleted the runtimes leaves only the first and last commands to run. Caches hold only downloads; snapshots, a repository after its setup.
- For another deployment, replace `spyria-` with `<deployment>-`; the name filter spares other deployments on the same daemon.
- On a member's machine, also `docker volume rm` the sign-ins (`spyria-cred-claude-code`, `spyria-cred-codex`) and harnesses (`spyria-harnesses`) if the machine is not added again.
- Added to another workspace instead, the new host removes these runtimes and volumes on connect, as unknown to that workspace.

### Outbound traffic

- Each runtime has its own Docker network; runtimes on a host cannot reach each other where Docker isolates networks (Docker Engine on Linux; some desktop Docker products do not).
- Outbound traffic from runtimes is not filtered. On a cloud VM you set up yourself, block the metadata endpoint (`169.254.169.254`) and private ranges in the provider's firewall; the cloud modules' runtime hosts already do.

### Several deployments on one machine

Every Docker object carries the deployment name `SPYRIA_DEPLOYMENT`: host container and state volume `<deployment>-host`, runtimes `<deployment>-rt-*`, dev chats' package caches `<deployment>-cache-*` and repository snapshots `<deployment>-snapshot-*`, sign-ins `<deployment>-cred-*`, harnesses `<deployment>-harnesses`. On a member's machine the container is `<deployment>-host` too (`spyria-host` for the default deployment); the commands Spyria shows always use the right name. Two deployments on one daemon, such as development and production, never see each other's runtimes.

## Disk usage and cleanup

**Runtimes**
- Cleaned automatically: stopped after 60 minutes idle, removed 7 days after they stopped. A runtime's Docker network is released as soon as it stops.
- On each connection, a host removes the runtimes Spyria no longer knows, and a package cache with the last runtime that uses it.
- Runtimes kept ready are replaced after a day. A host keeps the newest snapshot of each repository that keeps runtimes ready and removes the others once unused.
- Yours to prune: runtimes of hosts removed without deleting them, with their volumes, and a removed host's container ([removing a runtime host](#removing-a-runtime-host)).

**Runtime image**
- About 350 MB of it is Chromium, for `take_screenshot` and members' browsers, shared by every runtime of a host.
- Each member's browser is its own container next to a runtime, with up to 1 GB of memory. It stops after 10 minutes unused, is removed with its sign-ins when its runtime stops, and is refused when the host has less than 768 MB free.
- Downloads wait in the browser's volume on the host's disk until the member saves them: at most 30 minutes while the browser runs, never past the runtime, at most 4 GB per browser.
- `bun run agent:build` removes the image it replaces unless a container still uses it (old runtimes keep theirs until removed).
- Yours to prune: old runtime images once their runtimes are gone.

**Docker build cache**
- `agent:build` and `smoke:prod` prune it to 10 GB (`docker builder prune --max-used-space 10GB`). This also trims other projects' cache past that limit, oldest first, since the cache is the Docker daemon's.
- Yours to prune below 10 GB: `docker builder prune`.

**Base images**
- Yours to prune: images replaced by `--pull`, listed by `docker image ls --filter dangling=true`.

**Test harness volume**
- `agent:build` fills `spyria-test-harnesses` for the Docker tests. Remove it on a production-only machine if you do not run the tests.

**Postgres**
- The event store is append-only, except the workspace purge, the redaction of a deleted message's text and attachment names, and the deletion of messages, and of agent events other than session state, dated before a workspace's history period plus 7 days, a pull request or dev-loop card counting from its last change ([decision 0054](../decisions/0054-history-retention.md)), all three enforced by the event trigger. The `history.retention` job runs just after UTC midnight, and at once after a change of period or plan; it marks the messages the period hides, so no member syncs them, then deletes the expired ones in batches of 500 messages, each in its own transaction, skips suspended workspaces, deletes nothing for 7 days after the period gets shorter, whether by a plan change, an Admin's choice or billing being turned on, keeps the audit log's records (the text of deleted messages, and the pull request entries it copies into the workspace events), and records each run that deleted something in the audit log. The period is 90 days on Starter and unlimited on Team; Enterprise, and every workspace with billing off, uses the one an Admin sets in **Workspace settings › History** (unlimited by default).
- The audit log, including the last text of deleted messages, is kept forever unless an Admin sets a retention in the workspace settings.

## Backups

```sh
spyria backup
spyria restore backups/spyria-<time>.dump
```

Backing up:
- `spyria backup` dumps both databases (Spyria's and the gateway's) into `backups/` of the install folder, keeping the newest 7 of each (`--keep <n>`).
- An upgrade (`spyria upgrade`, **Upgrade to …** in the sidebar, or `spyria setup --version` when it changes the version) takes one first, and restores it if the new release does not start.
- Run it on a schedule, for example from cron, and copy `backups/` and `.env` off the machine.

`spyria restore`:
1. Reads the file whole first, and refuses one it cannot restore completely (a truncated file, a plain SQL dump).
2. Asks before replacing anything (`--yes` skips the question).
3. Backs up the database it replaces into `backups/`.
4. Stops the server, zero-cache, the gateway and the host.
5. Restores that database and drops zero-cache's replica so it is rebuilt.
6. Starts everything again.

What holds state:

| Volume | Holds | Back up |
|---|---|---|
| `<deployment>-postgres-data` | Spyria's database (data model, event store, job queue) and the gateway's `bifrost` database, in one Postgres cluster. | Yes. |
| `<deployment>-gateway-data` | The gateway's local data. | Yes. |
| `<deployment>-host` | The workspace host's pairing token. | Optional: a lost token means adding the host again. |
| `<deployment>-zero-data` | zero-cache's replica, rebuilt from Postgres. | No. |
| `<deployment>-updater-state` | The state of the last upgrade started from the app. | No. |
| `.env`, and the files of any [secret read from a file](./security.md#secrets-in-files) | Every secret, including `SPYRIA_SECRETS_KEY` (and `SPYRIA_PREVIOUS_SECRETS_KEYS` during a [rotation](./security.md#rotating-the-secrets-key)) and `SPYRIA_GATEWAY_ENCRYPTION_KEY`. | Yes, separately and securely: without these keys the stored SSO secrets, GitHub App keys and members' API keys cannot be decrypted. |

Good to know:
- For a consistent dump of both databases by hand (restore it with `psql` into an empty Postgres; `spyria restore` does not take it):

  ```sh
  spyria compose exec -T postgres pg_dumpall -U spyria > all-databases.sql
  ```

## Releases in a private repository

The `spyria` tool downloads releases with the login of the [GitHub CLI](https://cli.github.com) when it is signed in, and without signing in otherwise. Once Spyria's repository is private, run `gh auth login` on the machine where you run `spyria setup` or `spyria upgrade`, with an account that can read the repository; with several accounts, `gh auth switch` picks the one used. The login goes to GitHub's API only.

- To install or update the tool itself, download it for your machine (`spyria-darwin-arm64`, `spyria-darwin-x64`, `spyria-linux-arm64` or `spyria-linux-x64`):

  ```sh
  gh release download --repo Camil-H/spyria --pattern spyria-darwin-arm64 --output ~/.local/bin/spyria --clobber
  chmod +x ~/.local/bin/spyria
  ```

- **Upgrade to …** in the app has no GitHub login, so it needs a public repository: upgrade with the tool instead.
- The images are public, so runtime hosts and members' machines need no login.
