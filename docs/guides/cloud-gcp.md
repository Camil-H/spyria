# Install on Google Cloud

## What you need

- The [Google Cloud CLI](https://cloud.google.com/sdk/docs/install). Setup signs you in with `gcloud auth application-default login` when you are not.
- Owner on the project, since the module enables APIs and grants a service account access to its secrets.

Setup fetches everything else itself. The hostname's DNS can be anywhere: setup prints the record to create there ([DNS](#dns)).

## Run the installer

```sh
curl -fsSL https://spyria.dev/install | SPYRIA_SKIP_SETUP=1 sh
spyria setup --cloud gcp
```

Setup asks for:

1. The hostname, such as `spyria.example.com`, and the size: `small`, `medium` or `large` (about 6, 14 or 30 runtimes at once).
2. The project id and the region (default `europe-west1`): a Google Cloud region such as `us-central1`, as `gcloud compute regions list` names it, not a zone or another cloud's region.
3. Email, optional: a from address, and an SMTP URL with its login, from `SPYRIA_SETUP_SMTP_URL` or a hidden prompt. It lets Spyria email a sign-in code to external guests.

It fetches OpenTofu 1.10.6 and cosign 2.6.1 for your platform into `~/.spyria/tools/`, checks each against the checksum the `spyria` tool pins for it, and reuses them on later runs; an OpenTofu or cosign already installed is used only at those versions. It writes `~/spyria-gcp/main.tf`, the release's modules in `tofu/`, and `terraform.tfvars` (readable by you only). It takes the modules from the release's OpenTofu bundle (`spyria-tofu.json`) once cosign has checked that the Publish workflow signed the release checksums and the bundle matches its checksum, so `main.tf` points at `./tofu/modules/…`; a release published before the bundle existed (0.1.0-rc.10 and earlier) takes them from GitHub at its tag, which setup warns nothing verifies. It then runs `tofu init` and `tofu apply`. Enabling the Compute API makes Google create a `default` network with firewall rules open to the internet, which Spyria does not use: setup deletes it and its rules, unless a VM of the project uses it. It then prints the DNS record to create.

Setup asks for no sign-in app of the whole Spyria, so the first workspace uses its own provider. To let anyone sign in with a Google or Microsoft account, personal ones included, or through another OIDC provider, add its `google_client_id` and `google_client_secret`, `microsoft_client_id` and `microsoft_client_secret`, or `oidc_issuer`, `oidc_client_id` and `oidc_client_secret` to `terraform.tfvars` (redirect URI `https://<hostname>/auth/callback`), then run setup again: it keeps them.

Every question is also a flag (`spyria --help`): `--hostname`, `--size`, `--project`, `--region`, `--mail-from`, `--version` and `--folder`. `--no-start` writes the folder without applying; `--unattended` asks no question and applies without confirmation.

Setup keeps the OpenTofu state, which contains the deployment's passwords and keys, in a private, versioned Cloud Storage bucket of the project (`<project>-spyria-state`), written as `state.tf.json` in the folder, so the upgrade job and any machine running setup apply the same state. A backend you declare yourself in another file, like `backend.tf`, is kept instead; then Spyria upgrades from setup only.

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

Setup waits, in this order:

1. **The record in public DNS**, up to 30 minutes. It asks public resolvers every 15 seconds until the record answers with the load balancer's address.
2. **HTTPS**, up to an hour, until `https://<hostname>` answers while Google issues the certificate, which it starts once the record resolves.
3. **The setup link**, which it prints and offers to open. The link creates the first workspace, once.

### Getting the setup link later

If setup stopped before the link (you closed the terminal or pressed Ctrl-C, the DNS wait ran out, or HTTPS took longer than the hour), run it again:

```sh
spyria setup --cloud gcp
```

Press Enter at each question to keep the saved answer. It changes nothing when the answers have not changed, picks up the waits where they stopped, then prints the setup link and offers to open it. Once the first workspace exists, it says so and prints the address instead. For a folder other than `~/spyria-gcp`, run it inside that folder or add `--folder`.

- **The DNS wait ran out** (`The records are not in public DNS yet`): check the record's name and value at your DNS provider, that it is not proxied and that it is in the domain's zone; `dig +short A <hostname> @1.1.1.1` shows what public DNS answers. Then run the command again.
- **The HTTPS wait ran out** (`https://<hostname> does not answer yet`): the certificate is still being issued; `gcloud compute ssl-certificates list` shows its status. Run the command again later.

With `--unattended`, setup does not wait: it prints the record and the setup link.

## Upgrades

- A workspace admin upgrades from **Upgrade to …**, next to the version at the bottom of the sidebar: the server starts the upgrade job, a Cloud Run job of the `spyria-updater` image whose service account is Owner of the project, which applies the new release's root module and modules on the same state. It takes them only from the release's OpenTofu bundle (`spyria-tofu.json`), after cosign verifies that the Publish workflow signed the release checksums and the bundle matches its checksum. Spyria is unavailable for a few minutes; a failed job leaves the old release running, and its log is in Cloud Logging, under the upgrade job.
- The server may start that job, through Cloud Run Developer on that job. A server that is taken over could start it with another command or image and act with its rights ([decision 0043](../decisions/0043-upgrades-from-the-app.md)).
- Migrations only go forward: to go back after a migration that broke data, restore the database to a point in time before the upgrade.
- `spyria setup --cloud gcp --version <new version>` upgrades the control plane and keeps every other answer. Run without `--version`, setup follows a version upgraded from the app.
- Running `spyria setup --cloud gcp` again uses the folder's `terraform.tfvars` as defaults (`-` removes an optional answer) and applies the changes, keeping your own variables there.

### Updating runtime host VMs

Upgrades never replace runtime host VMs; they keep their pairing and runtimes. They show **Update available** in Workspace settings, where **Update now** updates them from Spyria. A host older than the release that brought **Update now** updates once with the command shown under it; so does a host that refuses with a reason. The hosts have no public address: to run the command, open a shell with the `runtime_host_access_command` setup prints (`gcloud compute ssh --tunnel-through-iap`, with OS Login; your account needs IAP-secured Tunnel User and Compute OS Admin Login), run `sudo -i`, then paste the command.

## What it runs

- **Server:** Cloud Run, one always-allocated instance with session affinity. It has no run.app address, so only the load balancer reaches it. Migrations run before the server in its container.
- **Images:** pulled through an Artifact Registry mirror of ghcr.io, which Cloud Run cannot pull from.
- **HTTPS:** a global HTTPS load balancer with a managed certificate. It accepts TLS 1.3 only (SSL policy `RESTRICTED`); Google picks the certificate's key type, the key exchange and the cipher suites ([decision 0041](../decisions/0041-cnsa-2-for-tls-and-hashes.md)).
- **zero-cache and gateway:** containers beside the server in its Cloud Run service, reached on localhost only, since Cloud Run counts any VM of the project, runtime hosts included, as internal.
- **Postgres:** Cloud SQL Postgres 18, private address only, with deletion protection. It uses Google's shared CA, whose certificates carry the instance's DNS name, and a private DNS zone resolves that name in the network, so every container checks the database's certificate and name. It accepts TLS 1.3 only.
- **Secrets:** Secret Manager.
- **Runtime host:** a Compute Engine VM without a public address, reaching the internet through Cloud NAT. Its runtimes cannot reach the metadata endpoint or private ranges.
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

## Without the spyria tool

The configuration uses two modules in [`deploy/tofu/modules/gcp`](../../deploy/tofu/modules/gcp):

- `control-plane`: the server, zero-cache, the model gateway and a managed Postgres, behind Google Cloud's HTTPS. It needs no Docker; runtimes never run on it.
- `runtime-host`: a VM running `spyria-host`, which dials out to the control plane.

1. Copy [`deploy/tofu/examples/gcp`](../../deploy/tofu/examples/gcp).
2. Replace each `source = "../../modules/…"` with `github.com/Camil-H/spyria//deploy/tofu/modules/…?ref=v<version>`.
3. Set the variables. The example declares every input below except `images`, which you add to the `control_plane` module block. Apply this configuration with `tofu` from then on: `spyria setup --cloud` rewrites `main.tf` and would drop it.
4. Run `tofu init` and `tofu apply` with OpenTofu 1.10 or later, then create the record of `tofu output dns_records` ([DNS](#dns)). `tofu output -raw setup_link` prints the setup link.

Each service carries a digest of its secrets, so applying a changed secret restarts the services in the same apply.

| Input | Meaning |
|---|---|
| `hostname` | Public hostname of Spyria. |
| `spyria_version`, `images` | Release of the published images, and the registry of a fork's own images. |
| `google_client_id` and `_secret`, `microsoft_client_id` and `_secret` | Optional account providers: a Google OAuth client and a Microsoft app for any organization and personal accounts, with the redirect URI `https://<hostname>/auth/callback`. |
| `oidc_issuer`, `oidc_client_id`, `oidc_client_secret` | Optional account provider of any other OIDC provider, all three or none. |
| `mail_from`, `smtp_url` | Optional email sending, both or none: the from address, such as `Spyria <no-reply@example.com>`, and an `smtp://` or `smtps://` URL with its login (sensitive). Lets Spyria email a sign-in code to external guests; any SMTP service works: Resend, Amazon SES, SendGrid or your organization's own. |
| `size` | `small`, `medium` or `large`: CPU and memory of the server and zero-cache, and the database's class; for a runtime host, about 6, 14 or 30 runtimes at once. Changing it restarts the runtime host VMs, stopping their running runtimes until the next prompt. |

| Output | Meaning |
|---|---|
| `origin_url` | Where Spyria answers. |
| `setup_link` | Creates the first workspace, once (sensitive). |
| `install_host_claim_url` | Pairs a runtime host with the first workspace, once (sensitive). Further hosts, each with its own `host_name`, take the claim URL of **Add runtime host**. |
| `dns_records` | The record to create at the DNS provider of the hostname ([DNS](#dns)). |
