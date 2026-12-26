# Install on your own machine

Install Spyria on a server you run, at home or at a provider, or on your own computer. For a managed cloud, see [AWS](./cloud-aws.md), [Azure](./cloud-azure.md) or [Google Cloud](./cloud-gcp.md).

## What you need

- A Linux machine or a Mac with Docker. On Linux the installer offers to install Docker Engine with Docker's own script; on a Mac, use Docker Desktop or OrbStack.
- A hostname, such as `spyria.example.com`.
- What the way people reach Spyria needs:

| Your situation | Choose | You also need |
|---|---|---|
| A laptop, or a machine that cannot open ports to the internet | [Tunnel](#tunnel) | The hostname on a domain of your Cloudflare account, and a Cloudflare API token |
| A server reachable from the internet on ports 80 and 443, directly or through port forwarding | [Direct](#direct) | An A or AAAA record pointing the hostname at the machine |
| A reverse proxy or load balancer that already serves HTTPS, or a private network with its own certificates | [Your own proxy](#your-own-proxy) | A proxy on the machine that terminates TLS and forwards to Spyria |

## Run the installer

```sh
curl -fsSL https://spyria.dev/install | sh
```

This installs the `spyria` tool, then runs its setup, which asks for:

1. **Install folder**, `~/spyria` by default. It holds the configuration, its secrets and the backups.
2. **Deployment name**, `spyria` by default. It starts the name of every Docker container and volume of the install, so two installs on one machine stay apart.
3. **Hostname**.
4. **How people reach Spyria:** `tunnel`, `direct` or `proxy` (see the table above).
5. **Cloudflare API token** (tunnel only), with the permissions setup names when it asks. It is used once and never stored.
6. **Account providers** and **email**, each optional ([External guests](#external-guests)).

In the install folder, it writes:

- `compose.yml`, the Docker Compose file of the release;
- `bifrost.json`, the model gateway's configuration;
- `Caddyfile`, used by direct HTTPS only;
- `.env`, your answers and the deployment's secrets, readable by you only;
- `backups/`, for [backups](./operations.md#backups) and upgrades.

Every question is also a flag (`spyria --help`); a flag setup does not know is refused:

| Flag | Answer |
|---|---|
| `--unattended` | Asks no question: every answer comes from a flag or its default. |
| `--folder <path>` | Install folder (default `~/spyria`). |
| `--name <name>` | Deployment name (default `spyria`). |
| `--hostname <hostname>` | Hostname. |
| `--https tunnel\|direct\|proxy` | How people reach Spyria (default `tunnel`). |
| `--google-client-id <id>` | Google account provider. |
| `--microsoft-client-id <id>\|create` | Microsoft account provider; `create` registers it with `az`. |
| `--oidc-issuer <url>`, `--oidc-client-id <id>` | OIDC account provider. |
| `--mail-from <address>` | From address of Spyria's emails, with `SPYRIA_SETUP_SMTP_URL`; `-` removes email sending. |
| `--version <version>` | Release to run (default: the tool's own). |
| `--images <registry>` | Registry of your own build of the images, for a fork (default: Spyria's published images). |
| `--port <port>` | Local port of the server (default `3300`). |
| `--no-host` | No runtime host on this machine. |
| `--host` | Turns the runtime host back on. |
| `--no-start` | Writes the folder without starting Spyria. |

Secrets are never flags, so they stay out of your shell history. Setup reads them from `SPYRIA_SETUP_CLOUDFLARE_TOKEN`, `SPYRIA_SETUP_GOOGLE_CLIENT_SECRET`, `SPYRIA_SETUP_MICROSOFT_CLIENT_SECRET`, `SPYRIA_SETUP_OIDC_CLIENT_SECRET`, `SPYRIA_SETUP_SMTP_URL` and `SPYRIA_SETUP_HOST_CLAIM_URL`:

```sh
printf 'Cloudflare API token: '; stty -echo; read -r SPYRIA_SETUP_CLOUDFLARE_TOKEN; stty echo; echo
export SPYRIA_SETUP_CLOUDFLARE_TOKEN
spyria setup --unattended --hostname spyria.example.com
```

## External guests

People sign in to Spyria with an account provider and join the workspaces that invite them. With none, people sign in only through their workspace's own provider. Only you create workspaces, with the links of [After setup](#after-setup). External guests, people outside the workspace's own sign-in provider such as a contractor or a client, sign in either way:

- **With a code by email**, once setup has a from address, such as `Spyria <no-reply@example.com>`, and an `smtp://` or `smtps://` URL with its login. Any SMTP service works: Resend, Amazon SES, SendGrid or your organization's own.
- **With an account**, through one of these apps, each with the redirect URI `https://<hostname>/auth/callback`:
  - **Google:** in Google Cloud › APIs & Services › Credentials, an OAuth client of type *Web application* with an *External* consent screen and the scopes `openid`, `email` and `profile`. Any Google account signs in, Gmail included.
  - **Microsoft:** in Microsoft Entra › App registrations, an app for *Accounts in any organizational directory and personal Microsoft accounts*, with a web redirect URI and a client secret. Answer `create` to have setup register it with `az`. A tenant that blocks user consent needs its Entra admin to consent on the first sign-in.
  - **Another OIDC provider:** its issuer URL, a client id and secret, with the scopes `openid`, `email` and `profile`. The provider must confirm the addresses it returns: a token saying `email_verified: false` is refused, one without the claim is trusted ([decision 0042](../decisions/0042-generic-oidc-trusts-an-unstated-confirmation.md)).

To add, replace or remove one later, run `spyria setup` again: an empty answer keeps a saved app; `-` removes it.

## How people reach Spyria

### Tunnel

Spyria reaches Cloudflare through a tunnel, so no port opens on the machine.

- Setup creates the tunnel and the hostname's DNS record with your API token.
- A hostname with other DNS records (an A or AAAA record of a website, say) is refused: delete them or choose another.

### Direct

Spyria serves HTTPS itself on ports 80 and 443, with a Let's Encrypt certificate.

- Before writing anything, setup checks that the hostname has an A or AAAA record, that ports 80 and 443 are free on the machine and, on rootless Docker, that ports below 1024 are allowed (`sudo sysctl net.ipv4.ip_unprivileged_port_start=80`).
- Then it waits for `https://<hostname>/health`. If no certificate is issued, it prints the last certificate error: usually the hostname does not point at the machine, or a firewall or the provider closes ports 80 and 443.
- The machine needs no public address of its own, only ports 80 and 443 reachable at the hostname's address: a VM in a private subnet with a public or elastic IP, a NAT gateway, firewall or home router forwarding TCP 80 and 443 to it, or a load balancer passing TCP through.
- It does not work on a private-only network or with a hostname pointing at a private address (`10.x`, `192.168.x`), since no certificate can be issued, nor behind a load balancer that serves HTTPS with its own certificate: choose your own proxy instead.

### Your own proxy

Spyria serves plain HTTP on `127.0.0.1:3300` (`--port` changes it), and your proxy serves HTTPS at the hostname. The proxy must:

- run on the machine, or forward to one that does, since the port answers on the machine only. A proxy in its own Docker container cannot reach the machine's `127.0.0.1`: join it to the network `<deployment>-network` (`docker network connect spyria-network <proxy container>`) and forward to `http://server:3000` instead;
- terminate TLS and forward plain HTTP, the whole origin, without a path prefix;
- forward to the server only, never to the model gateway (`gateway:8080`) or another service of the deployment: the gateway's admin API returns tool servers' header secrets in plain text. A proxy that discovers containers by itself (Traefik, nginx-proxy) must not pick up the deployment's other containers;
- pass WebSocket upgrades (`/zero/`, `/host`, `/api/stream`) and keep long-lived connections open;
- append the client's address to `X-Forwarded-For`, and be the only way in: rate limits on unauthenticated routes key on that address. Behind more than one proxy, such as a load balancer in front of nginx, set `SPYRIA_TRUSTED_PROXY` to their number ([settings](#settings)).

## After setup

Setup starts Spyria with a runtime host on the machine and prints the **setup link**. Open it and create the first workspace by signing in. To print the link again, run `spyria setup-link`; it is refused once a workspace exists.

Setup asks whether this Spyria serves **one organization** (the default of a first setup) or **several** (`--organizations`, [decision 0049](../decisions/0049-one-organization-or-several.md)). Serving one, it holds that single workspace: people join it by invite, and its Admins enforce your organization's provider and claim its domains in **Workspace settings › Single sign-on**. Teams divide it into channels, projects and roles.

Serving several, each other organization gets its own workspace; signing in never creates one. Print a **workspace link** and send it to the person who will be its first Admin:

```sh
spyria workspace-link
```

The link creates one workspace, once, within 7 days. That person names it and signs in with an account of this Spyria, or with their organization's provider, which their workspace then enforces; they can claim their organization's domain later in **Workspace settings › Single sign-on**. To revoke a link before it is used, run `spyria workspace-link --revoke '<link>'`. To list the links or the workspaces, or remove a client's workspace, see [operations](./operations.md#workspaces-on-this-spyria). The runtime host of this machine serves the first workspace only: pair a separate machine for each other workspace with **Add runtime host** in its settings.

### Billing

Serving several organizations, setup also asks whether this Spyria bills them (`--billing`). With `off`, the default, every workspace has every feature and no limit, as on a self-hosted install. With `stripe`, it sells the Starter and Team plans through your Stripe account ([decision 0053](../decisions/0053-plans-and-billing.md)). Before you answer `stripe`, in the Stripe dashboard:

1. Create the monthly and yearly prices of Team, each a standard per-unit price with a lookup key. Create every Team and runtime hour price in one currency: a Stripe customer pays in one, and the server refuses to start when the prices are in several or one has tiers instead of an amount per unit.
2. Create a meter for each runtime size (small, medium and large) that sums the seconds a runtime of that size ran, and on each meter a monthly metered price for an hour of that size, with a lookup key: per second with a decimal unit amount, or per hour with the quantity divided by 3600. A Team workspace includes some hours of each size each month, whatever its seats; these prices bill the hours beyond that.
3. Add a webhook endpoint at `https://<hostname>/api/billing/webhook` that sends the checkout, subscription and invoice events.
4. Under **Revenue recovery › Retries**, set the subscription status after the last retry to **leave it past due**. Spyria cancels a subscription itself 72 hours after a failed payment, so Stripe must never cancel it first.
5. In the billing settings for **subscriptions and invoices**, set the invoice finalization grace period to **72 hours**. Spyria reports the runtime hours to Stripe once a day, so the report of a month's last hours arrives after the month closes, and must still land on that month's invoice.
6. In the **customer portal** settings, let customers update their card, billing address and tax id, see their invoices and cancel; under subscription updates, offer both Team prices, schedule a change to a shorter interval at the end of the period, and leave quantity changes off, since seats follow the members.
7. Turn on **Stripe Tax** with your origin address.

Setup then takes the five lookup keys, the hours of each size a Team workspace includes each month (such as 40 or 7.5) and, optionally, the days of those hours the Team trial includes (`--runtime-trial-days`, 7 unless given) as flags, and the secret key of the account and the signing secret of the endpoint from `SPYRIA_SETUP_STRIPE_SECRET_KEY` and `SPYRIA_SETUP_STRIPE_WEBHOOK_SECRET`, or asks for them. `spyria setup --billing off` turns billing off and removes the Stripe settings from `.env`.

## Upgrades

Every member sees the version running at the bottom of the sidebar, under **Profile**. When a newer release is out, a workspace admin of an instance serving one organization (`SPYRIA_ORGANIZATIONS=one`) also sees **Upgrade to …** next to it, which opens what changed and runs the upgrade on this machine, through the `updater` service. An instance serving several organizations shows its workspace admins the version only and upgrades only on the machine, since an upgrade concerns every workspace. On the machine:

```sh
spyria upgrade            # the latest release, or: spyria upgrade 1.3.0
```

Both pull the new images (changing nothing if that fails), stop Spyria, back up both databases into `backups/`, write the new release files and version, start the new release and wait for `/health`. The new files are written only after the backup, so an upgrade interrupted before then (a reboot during the pull, Ctrl+C) leaves the install at the version that still runs, and running it again upgrades from there. `spyria upgrade` takes the release's `compose.yml`, `bifrost.json` and `Caddyfile` from its assets, and also replaces the `spyria` tool with the one of that release, after checking their checksums (and the signature of the checksums when cosign is installed); a release published before those assets existed takes the files from GitHub at its tag, with a warning.

- Once Spyria's repository is private, sign in with the GitHub CLI first ([operations](./operations.md#releases-in-a-private-repository)).
- If the new release does not start (a failed migration, no answer on `/health` in time), the upgrade puts back the old release files and version and restores both databases from the backup it just took, then starts the old release. Before going back, the upgrade prints the last lines of the migration log (or of the server log when `/health` did not answer) to its own output: the terminal for `spyria upgrade`, or `docker logs <deployment>-upgrade` for an upgrade started from the app, whose **Upgrade to …** dialog shows the reason in a sentence. After the rollback, `spyria compose logs migrate` shows the old release's migration, not the failed one.
- From the app, only a stable release newer than the one running, published on GitHub, whose updater image cosign verifies as signed by Spyria's Publish workflow for that version. Every workspace on the machine is unavailable for a few minutes; the audit log of the admin's workspace records who started it.
- The server asks GitHub for the newest release at most every 6 hours, and again when an admin starts an upgrade. `SPYRIA_RELEASE_CHECK=off` in `.env` turns that off; the sidebar then shows the version only, and Spyria upgrades only with `spyria upgrade`.
- Runtimes move to the new runtime image the next time they start; running ones keep theirs until they stop.
- Runtime hosts on other machines show **Update available** in Workspace settings (or on the member's profile), or **Update needed** when the host is too old and takes no work until updated. Either badge opens **Update now**, which updates a connected host from Spyria, including one too old that stays connected for it, and, behind **Update with a command instead**, the command that updates it in place: run the command when the host is **Offline**, refuses with a reason, or is older than the release that brought **Update now** (once). A host too old for this Spyria that can update itself stays **Online** with **Update needed**, runs no chat, and **Update now** updates it.

## What it runs

One Docker Compose project named after the deployment, on the network `<deployment>-network`:

- **Postgres**, with the volume `<deployment>-postgres-data`, and the one-shot `migrate`.
- **Server**, with the web app, on `127.0.0.1:3300`.
- **zero-cache**, with its replica in `<deployment>-zero-data`.
- **Model gateway**, with its database in Postgres and its local data in `<deployment>-gateway-data`. It publishes no port, and the server forwards only its sign-in callback to it: never route a proxy to it ([your own proxy](#your-own-proxy)).
- **Updater**, which runs upgrades started from the app.
- **Runtime host**, unless `--no-host`, with its state in `<deployment>-host`; its runtimes are `<deployment>-rt-*`.
- **Tunnel:** `<deployment>-cloudflared`. **Direct:** `<deployment>-caddy`, with its certificate in `<deployment>-caddy-data`.

## Good to know

- **On a laptop**, Spyria is unreachable while the machine sleeps, and running agent turns are interrupted. Docker and Compose's restart policies bring everything back on wake or restart.
- **Run one server:** agent streams, host connections and rate limits live in its process.
- **Outbound traffic from runtimes is not filtered.** On a cloud VM, block the metadata endpoint (`169.254.169.254`) and private ranges in the provider's firewall.
- **Verify an image** (keyless, from Spyria's Publish workflow):

  ```sh
  cosign verify ghcr.io/camil-h/spyria-server:<version> \
    --certificate-identity-regexp '^https://github.com/Camil-H/spyria/' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  ```

## Removing Spyria

In the install folder, for the default deployment `spyria`:

```sh
spyria backup                    # optional: a last backup into backups/
spyria compose down --volumes
```

This deletes the containers and the volumes of the Compose project: the databases, the gateway's keys and the host's state. Then remove the runtimes the host created ([removing a runtime host](./operations.md#removing-a-runtime-host)), and the install folder once you no longer need its backups.

What stays:

- with a tunnel, the tunnel and its DNS record in your Cloudflare account;
- with direct HTTPS or your own proxy, the DNS record at your DNS provider;
- the account provider apps you created.

## Settings

`.env` in the install folder holds the settings below. To change one, run `spyria setup` again and give the new answer: it keeps every other answer and the secrets. Set the others in `.env`, then run `spyria compose up -d`.

| Setting | Meaning |
|---|---|
| `SPYRIA_DEPLOYMENT` | Deployment name: lowercase letters, digits, dashes. |
| `SPYRIA_VERSION` | Release running, without `v`. `spyria upgrade` changes it. |
| `SPYRIA_IMAGES` | Image registry and namespace, default `ghcr.io/camil-h`. Only for a fork's own published images; a mirror of the originals does not work. |
| `SPYRIA_APP_ORIGIN` | `https://<hostname>`. |
| `SPYRIA_HTTPS` | `tunnel`, `direct` or `proxy`. |
| `SPYRIA_LOCAL_PORT` | The server's port on the machine, default `3300`. |
| `SPYRIA_TRUSTED_PROXY` | Where rate limits find the client's address: set by setup to `cloudflare` with a tunnel and `x-forwarded-for:1` otherwise. Your own proxy only: `x-forwarded-for:2` or `3` when that many proxies, each appending to `X-Forwarded-For`, stand in front of Spyria; setup keeps it. With fewer than set, clients could choose their own address; with more, every client shares the proxy's. |
| `SPYRIA_GOOGLE_CLIENT_ID` and `_SECRET`, `SPYRIA_MICROSOFT_CLIENT_ID` and `_SECRET` | Optional account providers ([External guests](#external-guests)). |
| `SPYRIA_OIDC_ISSUER`, `SPYRIA_OIDC_CLIENT_ID`, `SPYRIA_OIDC_CLIENT_SECRET` | Optional account provider of any other OIDC provider, all three or none. |
| `SPYRIA_SMTP_URL`, `SPYRIA_MAIL_FROM` | Optional email sending, both or none. |
| `SPYRIA_ORGANIZATIONS` | `one` (the default of a first setup): this Spyria holds a single workspace, the one its setup link creates. `several`, or unset: each organization gets its workspace from `spyria workspace-link` ([decision 0049](../decisions/0049-one-organization-or-several.md)). |
| `SPYRIA_BILLING` | `off`, or unset: every workspace has every feature and no limit. `stripe`: this Spyria sells the Starter and Team plans to each organization through your Stripe account ([billing](#billing), [decision 0053](../decisions/0053-plans-and-billing.md)). It needs `SPYRIA_ORGANIZATIONS=several` and the Stripe and runtime hours settings below: the server refuses to start without them, naming the missing one. `--billing` sets it, and setup keeps it. |
| `SPYRIA_STRIPE_SECRET_KEY`, `SPYRIA_STRIPE_WEBHOOK_SECRET` | With `stripe`: the secret key of the Stripe account (`sk_`, or a restricted key `rk_`) and the signing secret (`whsec_`) of its webhook endpoint at `https://<hostname>/api/billing/webhook`. Setup reads them from `SPYRIA_SETUP_STRIPE_SECRET_KEY` and `SPYRIA_SETUP_STRIPE_WEBHOOK_SECRET`. |
| `SPYRIA_STRIPE_TEAM_MONTHLY_LOOKUP_KEY`, `SPYRIA_STRIPE_TEAM_YEARLY_LOOKUP_KEY` | With `stripe`: the lookup keys of the monthly and yearly Team prices in Stripe (`--stripe-team-monthly-lookup-key`, `--stripe-team-yearly-lookup-key`). |
| `SPYRIA_STRIPE_RUNTIME_SMALL_LOOKUP_KEY`, `SPYRIA_STRIPE_RUNTIME_MEDIUM_LOOKUP_KEY`, `SPYRIA_STRIPE_RUNTIME_LARGE_LOOKUP_KEY` | With `stripe`: the lookup keys of the metered prices of an hour of each runtime size, for the hours beyond what the workspace includes (`--stripe-runtime-small-lookup-key`, `--stripe-runtime-medium-lookup-key`, `--stripe-runtime-large-lookup-key`). See [billing](#billing) for what to create in Stripe. |
| `SPYRIA_RUNTIME_HOURS_SMALL`, `SPYRIA_RUNTIME_HOURS_MEDIUM`, `SPYRIA_RUNTIME_HOURS_LARGE` | With `stripe`: the hours of each runtime size a Team workspace includes each month, whatever its seats, a number from 0 such as 40 or 7.5 (`--runtime-hours-small`, `--runtime-hours-medium`, `--runtime-hours-large`). |
| `SPYRIA_RUNTIME_TRIAL_DAYS` | With `stripe`, optional: how many days of those monthly hours the Team trial includes, a whole number from 0; 7 when unset (`--runtime-trial-days`). |
| `SPYRIA_ENTERPRISE_URL` | Optional: an `https:` URL or a `mailto:` address where members ask about the Enterprise plan. With billing on, Workspace settings mark each Enterprise feature "Enterprise Plan feature. Upgrade." and link the word Upgrade to it; without it, the notice has no link. The server refuses to start with any other value. |
| `SPYRIA_TERMS_URL`, `SPYRIA_PRIVACY_URL` | Optional, both or none: the `https:` URLs of your Terms of Service and Privacy Policy. With billing on, the creation of a free workspace links both and requires ticking "I accept the Terms of Service and the Privacy Policy"; the instance records the acceptance. Without them, no acceptance is asked. The server refuses to start with only one, or with a value that is not an `https:` URL ([decision 0057](../decisions/0057-self-serve-sign-up.md)). |
| `SPYRIA_RELEASE_CHECK` | `off` stops the server asking GitHub for the newest release, so Spyria upgrades only with `spyria upgrade`. |
| `SPYRIA_ACME_EMAIL` | Direct only: optional contact address for Let's Encrypt. |
| `SPYRIA_DOCKER_GROUP` | Group of the Docker socket for the host and the updater: `0` on macOS, `stat -c %g /var/run/docker.sock` on Linux. Setup sets it. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` | Optional export of traces and logs ([operations](./operations.md#traces)). |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | Trace sampling, default 10% of new traces. |

The secrets (`SPYRIA_TOKEN_SECRET`, `SPYRIA_SECRETS_KEY`, the passwords) are generated by setup and kept when it runs again. Never change `SPYRIA_SECRETS_KEY` or `SPYRIA_GATEWAY_ENCRYPTION_KEY` directly ([rotating the secrets key](./security.md#rotating-the-secrets-key)).
