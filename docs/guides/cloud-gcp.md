# Install on Google Cloud

## What you need

- The [Google Cloud CLI](https://cloud.google.com/sdk/docs/install).
- Owner on the project, since the module enables APIs and grants a service account access to its secrets.

## Run the installer

```sh
curl -fsSL https://spyria.dev/install | sh -s -- --cloud gcp
```

This installs the `spyria` tool, then runs its setup, which asks for:

- The hostname, such as `spyria.example.com`.
- The size: `small`, `medium` or `large` (about 6, 14 or 30 runtimes at once).
- The project id.
- The region: a Google Cloud region such as `us-central1`, as `gcloud compute regions list` names it, not a zone or another cloud's region.
- Email, optional, which lets Spyria email a sign-in code to [external guests](#external-guests):
  - a from address, such as `Spyria <no-reply@example.com>`;
  - an SMTP URL with its login, such as `smtps://user:password@host:465`, also read from `SPYRIA_SETUP_SMTP_URL`.

Setup then prints the DNS record to add at your DNS provider ([DNS](#dns)). Once it detects it in public DNS, Spyria goes live at `https://<hostname>`.

In the folder `~/spyria-gcp`, it writes:

- `main.tf`, the OpenTofu configuration;
- `tofu/`, the release's modules;
- `terraform.tfvars`, your answers, readable by you only.

Enabling the Compute API makes Google create a `default` network with firewall rules open to the internet, which Spyria does not use: setup deletes it and its rules, unless a VM of the project uses it.

Every question is also a flag (`spyria --help`): `--hostname`, `--size`, `--project`, `--region`, `--mail-from`, `--version` and `--folder`. `--no-start` writes the folder without applying.

## External guests

Setup asks for no sign-in app of the whole Spyria, so the first workspace signs in with its own provider. External guests, people outside that provider such as a contractor or a client, sign in either way:

- **With a code by email**, once setup has an email address and an SMTP URL.
- **With an account:** to let them sign in with a Google or Microsoft account, personal ones included, or through another OIDC provider, add its `google_client_id` and `google_client_secret`, `microsoft_client_id` and `microsoft_client_secret`, or `oidc_issuer`, `oidc_client_id` and `oidc_client_secret` to `terraform.tfvars` (redirect URI `https://<hostname>/auth/callback`), then run setup again: it keeps them.

## DNS

Setup prints one record to create at the DNS provider of the hostname, whichever it is (Cloudflare, your registrar, Cloud DNS…):

| Name | Type | Value |
|---|---|---|
| the hostname | `A` | the load balancer's address |

- **DNS only:** in Cloudflare, set it to **DNS only**, not proxied: Google issues the certificate only once the hostname points straight at its load balancer.
- **Keep it as long as Spyria runs.** Google renews the managed certificate only while the hostname points at the load balancer: deleting the record makes the next renewal fail, and HTTPS stops when the certificate expires.
- **A subdomain or the bare domain:** the record is an `A` record, which any DNS provider allows at the bare domain (`example.com`) too.
- **CAA records:** if the domain has any, one must allow `pki.goog` or `letsencrypt.org`.

## After setup

Setup waits up to 30 minutes in all, checking every 5 seconds, for each step in turn:

1. **The DNS record in public DNS**, until it answers with the load balancer's address.
2. **HTTPS**, until `https://<hostname>` answers while Google issues the certificate, which it starts once the record resolves.

Then it prints the setup link and offers to open it. The link creates the first workspace, once.

### Getting the setup link later

If setup stopped before the link (you closed the terminal or pressed Ctrl-C, or the 30 minutes ran out), run it again:

```sh
spyria setup --cloud gcp
```

Press Enter at each question to keep the saved answer. It changes nothing when the answers have not changed, picks up the waits where they stopped, then prints the setup link and offers to open it. Once the first workspace exists, it says so and prints the address instead. For a folder other than `~/spyria-gcp`, run it inside that folder or add `--folder`.

- **The records were not found** (`The records are not in public DNS yet`): check the record's name and value at your DNS provider, that it is not proxied and that it is in the domain's zone; `dig +short A <hostname> @1.1.1.1` shows what public DNS answers. Then run the command again.
- **HTTPS did not answer** (`https://<hostname> does not answer yet`): the certificate is still being issued; `gcloud compute ssl-certificates list` shows its status. Run the command again later.

## Upgrades

- A workspace admin upgrades from **Upgrade to …**, next to the version at the bottom of the sidebar. Spyria is unavailable for a few minutes; a failed upgrade leaves the old release running, and its log is in Cloud Logging, under the upgrade job.
- Setup keeps the OpenTofu state, which contains the deployment's passwords and keys, in a private, versioned Cloud Storage bucket of the project (`<project>-spyria-state`), written as `state.tf.json` in the folder, so the upgrade job and any machine running setup apply the same state. A backend you declare yourself in another file, like `backend.tf`, is kept instead; then Spyria upgrades from setup only.

### Updating runtime host VMs

Upgrades never replace runtime host VMs; they keep their pairing and runtimes. They show **Update available** in Workspace settings, where **Update now** updates them from Spyria.

When a host cannot update from Spyria (it is older than the release that brought **Update now**, or it refuses with a reason), Workspace settings shows a command to run on the host instead. The hosts have no public address, so open a shell on them through Identity-Aware Proxy:

1. Make sure your account has the roles IAP-secured Tunnel User and Compute OS Admin Login on the project.
2. Run the `runtime_host_access_command` setup prints (`gcloud compute ssh --tunnel-through-iap …`).
3. Run `sudo -i`, then paste the command.

## What it runs

- **Server:** Cloud Run, one always-allocated instance with session affinity. It has no run.app address, so only the load balancer reaches it. Migrations run before the server in its container.
- **Images:** pulled through an Artifact Registry mirror of ghcr.io, which Cloud Run cannot pull from.
- **HTTPS:** a global HTTPS load balancer with a managed certificate.
- **zero-cache and gateway:** containers beside the server in its Cloud Run service, reached on localhost only, since Cloud Run counts any VM of the project, runtime hosts included, as internal.
- **Postgres:** Cloud SQL Postgres 18, private address only, with deletion protection.
- **Secrets:** Secret Manager.
- **Runtime host:** a Compute Engine VM without a public address, reaching the internet through Cloud NAT. Its runtimes cannot reach the VM's metadata endpoint (`169.254.169.254`, which hands out the VM's Google Cloud credentials) or private address ranges (such as `10.0.0.0/8` and `192.168.0.0/16`, where the database and the internal services are).
- **zero-cache replica:** an in-memory volume of 2, 5 and 8 GiB by size; its first sync may take up to 10 minutes, Cloud Run's maximum.

## Good to know

- **Size for the zero-cache replica.** zero-cache keeps its SQLite replica on the container's local storage (SQLite's write-ahead log does not work on network file systems) and rebuilds it from Postgres on start. It answers only after that first sync. Check that the replica's room and first sync under [What it runs](#what-it-runs) fit the database with room to grow.
- **zero-cache waits for the migrations** to create its publication and let its role replicate: it waits for the server and the gateway's configuration beside it.
- **Health checks:** the platform uses `GET /health/live` (the process and its database), not `/health`, which also fails while zero-cache rebuilds or the gateway restarts ([operations](./operations.md#health)).
- **Client addresses:** `SPYRIA_TRUSTED_PROXY=x-forwarded-for:2` makes rate limits key on the client's address, not the load balancer's.

## Removing it

```sh
spyria remove --cloud gcp
```

It asks you to type the hostname (`--yes` skips the question), then deletes every resource setup made, and nothing else in the project. It takes one to three hours, since Google releases the network only late. It waits until the end; if it stops, run it again: it picks up where it stopped.

1. It turns off the database's deletion protection. The database's backups go with it; with `--keep-backups`, Cloud SQL keeps them and takes a final one, until you delete them.
2. It destroys everything but the network and the APIs it depends on.
3. It deletes the network's peering with Cloud SQL, which Google keeps in use for a while after the database is deleted (up to an hour).
4. It waits until Google releases the Cloud Run addresses `serverless-ipv4-…` of the network, one to two hours after the services are deleted (up to three hours), then destroys the network.
5. It deletes the deployment's state from the state bucket `<project>-spyria-state`, then the bucket if no other deployment keeps its state there.

What stays:

- the APIs setup enabled;
- the DNS record you created at your DNS provider;
- the folder, with your answers in `terraform.tfvars`, and the tools setup fetched in `~/.spyria/tools/`.

## Settings

`terraform.tfvars` holds the settings below. Change one there, then run `spyria setup --cloud gcp` again to apply it; setup keeps your own variables too.

| Setting | Meaning |
|---|---|
| `hostname` | Public hostname of Spyria. |
| `project`, `region` | Google Cloud project and region of the deployment. |
| `spyria_version` | Release of Spyria. `spyria setup --cloud gcp --version <new version>` changes it and keeps every other answer. |
| `size` | `small`, `medium` or `large`: CPU and memory of the server and zero-cache, and the database's class; for a runtime host, about 6, 14 or 30 runtimes at once. Changing it restarts the runtime host VMs, stopping their running runtimes until the next prompt. |
| `google_client_id` and `_secret`, `microsoft_client_id` and `_secret` | Optional account providers: a Google OAuth client and a Microsoft app for any organization and personal accounts, with the redirect URI `https://<hostname>/auth/callback`. |
| `oidc_issuer`, `oidc_client_id`, `oidc_client_secret` | Optional account provider of any other OIDC provider, all three or none. |
| `mail_from`, `smtp_url` | Optional email sending, both or none: the from address, such as `Spyria <no-reply@example.com>`, and an `smtp://` or `smtps://` URL with its login (sensitive). Lets Spyria email a sign-in code to external guests; any SMTP service works: Resend, Amazon SES, SendGrid or your organization's own. |
