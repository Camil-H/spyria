# Troubleshooting

## First checks

Run `spyria doctor`. It checks:

- Docker, each service and its healthcheck;
- the server's start check (the list of settings it refuses);
- the disk and the image versions;
- what exposes the install: a `.env` other users of the machine can read, a missing, default or short credential in it, and a port a service publishes beyond the machine;
- with direct HTTPS, the certificate, warning when it expires in under 14 days.

Then read the logs of the service in question: `spyria compose logs <service>`, for example `server`, `zero-cache`, `gateway` or `host`.

## During setup

### Setup says this machine holds the data of an earlier deployment

- Cause: the install folder has no `.env` with that deployment's secrets, while its Postgres, zero-cache and gateway volumes are still on the machine. New secrets would not open them.
- Fix: put back the `.env` you copied off the machine with your [backups](./operations.md#backups) and run setup again, or choose another deployment name with `--name`.
- To start over without that data, remove the volumes setup names with `docker volume rm`.

### Docker refuses setup on Linux

- Cause: your user is not in the `docker` group.
- Fix: `sudo usermod -aG docker $(id -un)`, then log out and back in.

### Setup stops at the Cloudflare step

- Cause: the API token lacks a permission.
- Fix: give it *Account > Cloudflare Tunnel > Edit*, *Zone > DNS > Edit* and *Zone > Zone > Read*, plus the Access and Email Routing ones for those steps (`spyria --help` lists them).

### With direct HTTPS, setup says Caddy could not get its certificate

- Cause: the hostname does not point at this machine's public address, or a firewall or the provider closes ports 80 and 443 to the internet. Setup prints Caddy's last certificate error.
- Fix: correct the DNS record or open the ports, then run `spyria setup` again; `spyria compose logs caddy` shows more.

## Spyria does not load or sync

### The server keeps restarting

- Cause: the production check failed.
- Fix: `spyria compose logs server` lists every problem; `spyria doctor` shows them too.
- With `SPYRIA_ENV=production` (set by the image), the server refuses to start on a bad setting and prints `Spyria cannot start in production:` with one line per problem. It checks that:

  - `SPYRIA_AUTH_MODE` is `sso`;
  - `SPYRIA_TOKEN_SECRET` has at least 64 characters, `SPYRIA_SECRETS_KEY` and `SPYRIA_SETUP_TOKEN` at least 32, and are not a development default (`spyria` or `spyria-dev-…`);
  - `SPYRIA_APP_ORIGIN` starts with `https://` and `SPYRIA_OIDC_REDIRECT_URI` is on it;
  - `SPYRIA_GATEWAY_URL`, `SPYRIA_GATEWAY_ADMIN_USER` and `SPYRIA_GATEWAY_ADMIN_PASSWORD` are set, the login not a development default;
  - `SPYRIA_INSTALL_HOST_TOKEN`, if set, is 16 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`;
  - the three `SPYRIA_OIDC_*` keys are all set or none;
  - `SPYRIA_TRUSTED_PROXY` is unset, `cloudflare`, or `x-forwarded-for:1` to `3`.

### `502` from the proxy

- Cause: the proxy forwards to `https://`, but the server speaks plain HTTP on the Compose network.
- Fix: forward to `http://server:3000`.
- With the `direct` profile, Caddy shows the "Spyria is briefly unavailable" page instead, while the server is stopped or restarting; `spyria compose logs server` says why it is not up.

### The app loads but never syncs

- Cause: the proxy drops WebSocket upgrades on `/zero/`, or zero-cache is down. Then `/health` answers `503` naming `zero`, and the server logs `zero.unreachable`.
- Fix: let the proxy pass WebSocket upgrades on `/zero/`, or bring zero-cache back up.

## Signing in

### The setup link says the deployment is being set up

- Cause: the link lacks the setup token, or a workspace already exists.
- Fix: `spyria setup-link` prints the link again while no workspace exists.

### "Your provider did not confirm this address"

- Cause: a generic OIDC provider sent `email_verified: false` for the address, or Google did not confirm it ([decision 0042](../decisions/0042-generic-oidc-trusts-an-unstated-confirmation.md)).
- Fix: confirm the address at the provider. Through Google, the account is not a confirmed one.

### "Sign-in through your provider did not complete"

- Cause: Spyria could not check the provider's answer. The server logs the reason as `auth.callback_failed`, for example a client secret the provider rejected, an issuer that does not match the provider's, or a sign-in started in another browser.
- Fix: filter the server's logs on `auth.callback_failed` and correct what its message names, usually the issuer, client id or client secret of the sign-in app.

### "Your provider gave no email address that Spyria can trust for this sign-in"

- Cause: the provider's ID token carries no email address, or one from a domain the provider does not manage.
- Fix: through a generic OIDC provider, ask for the `email` scope and send the `email` claim.

### Microsoft refuses personal accounts or accounts of other organizations

- Cause: the deployment's Microsoft app is registered for one directory only.
- Fix: in Microsoft Entra, set its supported account types to *Accounts in any organizational directory and personal Microsoft accounts*.

### "Microsoft signed you in as …, but your address here is …"

- Cause: Microsoft signs people in with their sign-in name (user principal name), never the mail attribute ([decision 0029](../decisions/0029-account-sign-in-and-workspace-sso.md)), and it differs from the address the person has in Spyria. The same mismatch keeps a member or an invitee out of a workspace that signs in through Microsoft.
- Fix: an Admin whose address is their sign-in name sets up the provider. Invite people at their sign-in name; before Microsoft is enforced, Single sign-on lists the addresses of the workspace to check.

### An external guest does not receive the sign-in code

- Cause: Spyria answers every request the same, sent or not, so the screen cannot tell. No code is sent when email sending is not set, the address has no external-guest invite or live guest membership in a workspace that enforces SSO and has a verified domain, or the address is at a claimed domain. The SMTP server may also have refused the email (the server logs `auth.email_code_not_sent`), the email may sit in spam, or the address asked too many times within the hour (`429`).
- Fix: check `SPYRIA_SMTP_URL` and `SPYRIA_MAIL_FROM` ([operations](./operations.md)) and the SMTP service's own log, check the invite's address and role and the workspace's claimed domain, ask the guest to look in spam, and wait an hour after too many requests.

### The address "already signs in with another account"

- Cause: another account was bound to that address first, at this provider or another.
- Fix: sign in with that account.

## Agents and runtime hosts

### A prompt says the runtime image is missing

- Cause: the host could not pull it; `docker logs <deployment>-host` has the registry's reason.
- Fix: a host built from a clone (no `SPYRIA_IMAGES`) accepts only a local content ID: run `bun run agent:build` there, or load the same image.
- From a clone before the first build, the prompt reads "Spyria's runtime image is not built: run bun run agent:build". Build it, then restart the server ([runtime image](./operations.md#runtime-image)).

### The host profile cannot reach Docker

- Cause: `SPYRIA_DOCKER_GROUP` is not the group of `/var/run/docker.sock` (Linux), or Docker runs rootless.
- Fix: set `SPYRIA_DOCKER_GROUP` to the output of `stat -c %g /var/run/docker.sock` ([settings](./install.md#settings)).

### Runtimes stop starting after many chats

- Cause: the host ran out of Docker address pools.
- Fix: see [Many runtimes on one host](./operations.md#many-runtimes-on-one-host).

### A runtime host shows "Update needed" and takes no work, or a chat says the runtime host or your machine needs an update

- Cause: its protocol is older than the server's minimum.
- Fix: if it is **Online**, click its badge, then **Update now**. If it is **Offline**, it is not connected, or older than the release that brought **Update now** and refused: run the command the badge shows on that machine (behind **Update with a command instead** while it is Online).

### Adding a tool server says it "could not start its sign-in"

- Cause: the gateway could not start the server's sign-in; the message ends with the gateway's reason, also in the server log, event `connection.sign_in_refused`. Usually the address is wrong, the server publishes no sign-in metadata, or the client ID and secret of your organization's app are wrong.
- Fix: check the address. For a provider that lets no app register itself (Google's Gmail, Drive and Calendar servers), Spyria asks for your organization's app instead: see [Servers that need your organization's app](../features/agents.md#servers-that-need-your-organizations-app).

### Adding a tool server says it "could not finish its sign-in"

- Cause: you signed in at the provider, then the gateway could not finish. It either could not exchange the sign-in for a token, or could not connect to the server with it. The message ends with the gateway's reason, also in the server log, event `connection.sign_in_failed`. Spyria removes the server, so nothing is left half added.
- Fix: act on the reason. `unsupported protocol version` means the server uses a newer version of the MCP protocol than the gateway knows: it needs a Spyria release with a newer gateway. `mcp protocol version above the configured maximum` means the gateway still holds the protocol limit an earlier upgrade kept: from 0.1.0-rc.33 the gateway lifts it each time it starts, so upgrade, or restart the gateway once on 0.1.0-rc.33 or later.

## After a key changed

### SSO client secrets or GitHub App keys stop working

- Cause: `SPYRIA_SECRETS_KEY` changed without the previous value in `SPYRIA_PREVIOUS_SECRETS_KEYS`.
- Fix: put the previous value there; otherwise enter every secret again. To change the key, [rotate it](./security.md#rotating-the-secrets-key).

### Members' API keys stop working

- Cause: `SPYRIA_GATEWAY_ENCRYPTION_KEY` changed.
- Fix: restore it; otherwise wipe the gateway's database and have members add their keys again.

## Warnings from `spyria doctor`

### `.env` is readable by other users

- Cause: something rewrote it with a wider mode. Setup and `spyria upgrade` write it readable by you only.
- Fix: `chmod 600 .env` in the install folder.

### A default or short credential

- Fix for most: set a new value from `openssl rand -hex 32` in `.env`, then `spyria compose up -d`.
- `SPYRIA_SECRETS_KEY`: [rotate it](./security.md#rotating-the-secrets-key), or the stored SSO secrets and GitHub App keys are lost.
- `SPYRIA_GATEWAY_ENCRYPTION_KEY`: changes only with the gateway's database wiped; members then add their API keys again.
- `SPYRIA_POSTGRES_PASSWORD` (role `spyria`) or `SPYRIA_GATEWAY_DB_PASSWORD` (role `bifrost`): Postgres keeps the password it started with, so set the new one there first with `spyria compose exec postgres psql -U spyria`, then `\password spyria` or `\password bifrost`.

### A service publishes a port

- Cause: a `compose.yml` edited by hand publishes it on every address.
- Fix: publish it on `127.0.0.1` only, or remove it. Cloudflare's tunnel reaches the server without any published port.

## Cloud installs

### The site answers `503` for a while after a restart

- Cause: zero-cache rebuilds its replica from Postgres at each start; the server itself stays up (`/health/live`).
- Fix: wait for the rebuild to finish.

### On Azure, the hostname has no HTTPS

- Fix: run `spyria setup --cloud azure` again once the DNS records exist, unproxied: it binds the hostname and creates the certificate ([Azure](./cloud-azure.md#after-setup)).

### On Google Cloud, the certificate stays provisioning

- Cause: the hostname's `A` record must point at the load balancer's address before Google issues it.
- Fix: point it there. Issuing can take up to an hour, longer than setup waits: run `spyria setup --cloud gcp` again later to get the setup link.
