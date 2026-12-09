# Install on Azure

## What you need

- [OpenTofu](https://opentofu.org/docs/intro/install/).
- The [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli). Setup signs you in with `az login` when you are not.
- Owner, or Contributor with User Access Administrator, on the subscription, since the module grants Key Vault roles.

## Run the installer

```sh
curl -fsSL https://spyria.dev/install | SPYRIA_SKIP_SETUP=1 sh
spyria setup --cloud azure
```

Setup asks for:

1. The hostname, such as `spyria.example.com`, and the size: `small`, `medium` or `large` (about 6, 14 or 30 runtimes at once).
2. The subscription, by id or name (default: the one the Azure CLI is signed in to), and the region (default `westeurope`).
3. The Azure DNS zone of the hostname and its resource group, or nothing when the DNS is elsewhere.
4. Email, optional: a from address, and an SMTP URL with its login, from `SPYRIA_SETUP_SMTP_URL` or a hidden prompt. It lets Spyria email a sign-in code to external guests.

It writes `~/spyria-azure/main.tf`, the release's modules in `tofu/`, and `terraform.tfvars` (readable by you only). It takes the modules from the release's OpenTofu bundle (`spyria-tofu.json`) after checking it against the release checksums, whose signature it checks when cosign is installed, so `main.tf` points at `./tofu/modules/…`; a release published before the bundle existed (0.1.0-rc.10 and earlier) takes them from GitHub at its tag, which setup warns nothing verifies. It registers the Azure resource providers the deployment uses (Container Apps, Compute, PostgreSQL, Key Vault, Managed Identity, Network, Log Analytics and Storage), which takes a few minutes on a new subscription, then runs `tofu init` and `tofu apply`, then prints the DNS records to create, if any, the certificate command and the setup link.

Setup asks for no sign-in app of the whole Spyria, so the first workspace uses its own provider. To let anyone sign in with a Google or Microsoft account, personal ones included, or through another OIDC provider, add its `google_client_id` and `google_client_secret`, `microsoft_client_id` and `microsoft_client_secret`, or `oidc_issuer`, `oidc_client_id` and `oidc_client_secret` to `terraform.tfvars` (redirect URI `https://<hostname>/auth/callback`), then run setup again: it keeps them.

Every question is also a flag (`spyria --help`): `--hostname`, `--size`, `--subscription`, `--region`, `--dns-zone`, `--dns-zone-resource-group`, `--bind-hostname yes|no`, `--mail-from`, `--version` and `--folder`. `--no-start` writes the folder without applying; `--unattended` asks no question and applies without confirmation.

Setup keeps the OpenTofu state, which contains the deployment's passwords and keys, in a storage account of the subscription reached with Entra ID only (resource group `spyria-state`), written as `state.tf.json` in the folder, so the upgrade job and any machine running setup apply the same state. A backend you declare yourself in another file, like `backend.tf`, is kept instead; then Spyria upgrades from setup only.

## After setup

Create the two DNS records setup prints, if any: the CNAME and the `asuid` TXT record that proves you own the hostname. In Cloudflare, set them to **DNS only**: Azure issues the certificate only once the hostname points straight at the app.

Setup then waits until the records are in public DNS (up to 30 minutes), binds the hostname with the managed certificate the module creates, using `az containerapp hostname bind` (the provider cannot bind a managed certificate), waits until `https://<hostname>` answers (up to an hour while the certificate is issued) and offers to open the setup link, which creates the first workspace. Stopped or timed out, `spyria setup --cloud azure` picks up from there. With `--unattended`, setup does not wait: it prints the records, then `spyria setup --cloud azure --bind-hostname yes` and the `certificate_command` to run once they exist, and the setup link (`tofu output -raw setup_link`).

## Upgrades

- A workspace admin upgrades from **Upgrade to …**, next to the version at the bottom of the sidebar: the server starts the upgrade job, a Container Apps job of the `spyria-updater` image whose identity is Owner of the subscription, which applies the new release's root module and modules on the same state. It takes them only from the release's OpenTofu bundle (`spyria-tofu.json`), after cosign verifies that the Publish workflow signed the release checksums and the bundle matches its checksum. Spyria is unavailable for a few minutes; a failed job leaves the old release running, and its log is in the Log Analytics workspace of Spyria.
- The server may start that job, through Contributor on that job. A server that is taken over could start it with another command or image and act with its rights ([decision 0043](../decisions/0043-upgrades-from-the-app.md)).
- Migrations only go forward: to go back after a migration that broke data, restore the database to a point in time before the upgrade.
- `spyria setup --cloud azure --version <new version>` upgrades the control plane and keeps every other answer. Run without `--version`, setup follows a version upgraded from the app.
- Running `spyria setup --cloud azure` again uses the folder's `terraform.tfvars` as defaults (`-` removes an optional answer) and applies the changes, keeping your own variables there.

### Updating runtime host VMs

Upgrades never replace runtime host VMs; they keep their pairing and runtimes. They show **Update available** in Workspace settings, where **Update now** updates them from Spyria. A host older than the release that brought **Update now** updates once with the command shown under it; so does a host that refuses with a reason. The hosts accept no inbound traffic: to run the command, save it as `update.sh` in the current folder and run the `runtime_host_access_command` setup prints (`az vm run-command invoke … --scripts @update.sh`), which runs it as root.

### Who can apply

- Planning reads the Key Vault's secrets, so only accounts granted them can apply. With `secret_admin_object_ids` empty, the account applying is granted.
- To let others apply (another admin, a CI service principal), list every applying account's object id, yours included, on one line in `terraform.tfvars`, such as `secret_admin_object_ids = ["<yours>", "<ci>"]`, and apply once from an account that already can.
- An unlisted account is refused before anything changes, so no apply takes access from another.
- The module waits two minutes for each Key Vault grant to take effect.

## What it runs

- **Server:** Container Apps, one replica, migrations in an init container.
- **HTTPS:** the app's ingress with a managed certificate. Container Apps accepts TLS 1.2 and 1.3 and offers no setting to require 1.3, and Azure picks the certificate's key type ([decision 0041](../decisions/0041-cnsa-2-for-tls-and-hashes.md)).
- **zero-cache and gateway:** apps with internal ingress.
- **Postgres:** Flexible Server 18 in a delegated subnet, with a lock against deletion outside OpenTofu. Every container checks the database's certificate and name against DigiCert Global Root G2 and Microsoft's 2017 roots, which the module carries. It accepts TLS 1.3 only. Azure's China regions, still on DigiCert Global Root CA, are not supported.
- **Secrets:** Key Vault, read by a managed identity.
- **Runtime host:** a Linux VM with no inbound rule. Its runtimes cannot reach the metadata endpoint, the WireServer (`168.63.129.16`) or private ranges.
- **zero-cache replica:** ephemeral storage of 4 GiB at `small` and 8 GiB at `medium` and `large`; its first sync may take up to 30 minutes.

## Good to know

- **Size for the zero-cache replica.** zero-cache keeps its SQLite replica on the container's local storage (SQLite's write-ahead log does not work on network file systems) and rebuilds it from Postgres on start. It answers only after that first sync. Check that the replica's room and first sync under [What it runs](#what-it-runs) fit the database with room to grow.
- **zero-cache waits for the migrations** to create its publication and let its role replicate: a first container waits up to 10 minutes for both.
- **Health checks:** the platform uses `GET /health/live` (the process and its database), not `/health`, which also fails while zero-cache rebuilds or the gateway restarts ([operations](./operations.md#health)).
- **Client addresses:** `SPYRIA_TRUSTED_PROXY=x-forwarded-for:1` makes rate limits key on the client's address, not the load balancer's.
- **Region and capacity.** A new subscription may be offered no Postgres Flexible Server in some regions (`ParameterOutOfRange: The value of the 'Version' should be in: []`): `az postgres flexible-server list-skus --location <region>` lists the versions a region offers you. When a region is out of capacity for the runtime host's VM (`SkuNotAvailable`), set another size of 2, 4 or 8 vCPUs, such as `runtime_host_vm_size = "Standard_D2as_v5"`, in `terraform.tfvars` and run setup again.
- **Replication slot:** Azure does not let `max_slot_wal_keep_size` be set, so zero-cache's slot keeps its WAL without a cap; the database's storage grows by itself instead of filling up.

## Removing it

```sh
spyria remove --cloud azure
```

It asks you to type the hostname (`--yes` skips the question), then deletes every resource setup made, and nothing else in the subscription. It takes about 30 minutes. If it stops, run it again: it picks up where it stopped.

1. It unbinds the hostname's managed certificate, which Azure does not delete while it is bound.
2. It runs `tofu destroy`, which deletes the resource group `spyria` with the database, the certificate and the Key Vault, which it purges. Azure deletes the database's backups with it, so `--keep-backups` is refused: back the database up yourself first.
3. It deletes the deployment's state from the storage account of the resource group `spyria-state`, then the account and the group if no other deployment keeps its state there.

What stays:

- an Azure DNS zone you created for the hostname;
- the folder, with your answers in `terraform.tfvars`.

## Without the spyria tool

The configuration uses two modules in [`deploy/tofu/modules/azure`](../../deploy/tofu/modules/azure):

- `control-plane`: the server, zero-cache, the model gateway and a managed Postgres, behind Azure's HTTPS. It needs no Docker; runtimes never run on it.
- `runtime-host`: a VM running `spyria-host`, which dials out to the control plane.

1. Copy [`deploy/tofu/examples/azure`](../../deploy/tofu/examples/azure).
2. Replace each `source = "../../modules/…"` with `github.com/Camil-H/spyria//deploy/tofu/modules/…?ref=v<version>`.
3. Set the variables. The example declares every input below except `images`, which you add to the `control_plane` module block. Apply this configuration with `tofu` from then on: `spyria setup --cloud` rewrites `main.tf` and would drop it.
4. Run `tofu init` and `tofu apply`; `tofu output -raw setup_link` prints the setup link.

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
| `dns_records` | The records to create when the module does not manage the DNS zone. |
