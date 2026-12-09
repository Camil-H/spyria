# Install on AWS

## What you need

- The [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), 2.32 or later. Setup signs you in with it when you are not: `aws sso login` when your profile uses IAM Identity Center, `aws login` otherwise.
- `AdministratorAccess`, or `PowerUserAccess` with `IAMFullAccess`, since the module creates IAM roles.

Setup fetches everything else itself. The hostname's DNS can be anywhere: setup prints the records to create there ([DNS](#dns)).

## Run the installer

```sh
curl -fsSL https://spyria.dev/install | SPYRIA_SKIP_SETUP=1 sh
spyria setup --cloud aws
```

Setup asks for:

1. The hostname, a subdomain such as `spyria.example.com`, and the size: `small`, `medium` or `large` (about 6, 14 or 30 runtimes at once).
2. The AWS region (default `eu-west-1`).
3. Email, optional: a from address, and an SMTP URL with its login, from `SPYRIA_SETUP_SMTP_URL` or a hidden prompt. It lets Spyria email a sign-in code to external guests.

It fetches OpenTofu 1.10.6 and cosign 2.6.1 for your platform into `~/.spyria/tools/`, checks each against the checksum the `spyria` tool pins for it, and reuses them on later runs; an OpenTofu or cosign already installed is used only at those versions. It writes `~/spyria-aws/main.tf`, the release's modules in `tofu/`, and `terraform.tfvars` (readable by you only). It takes the modules from the release's OpenTofu bundle (`spyria-tofu.json`) once cosign has checked that the Publish workflow signed the release checksums and the bundle matches its checksum, so `main.tf` points at `./tofu/modules/…`; a release published before the bundle existed (0.1.0-rc.10 and earlier) takes them from GitHub at its tag, which setup warns nothing verifies. It then runs `tofu init` and `tofu apply`, and prints the DNS records to create.

Setup asks for no sign-in app of the whole Spyria, so the first workspace uses its own provider. To let anyone sign in with a Google or Microsoft account, personal ones included, or through another OIDC provider, add its `google_client_id` and `google_client_secret`, `microsoft_client_id` and `microsoft_client_secret`, or `oidc_issuer`, `oidc_client_id` and `oidc_client_secret` to `terraform.tfvars` (redirect URI `https://<hostname>/auth/callback`), then run setup again: it keeps them.

Every question is also a flag (`spyria --help`): `--hostname`, `--size`, `--region`, `--bind-hostname yes|no`, `--mail-from`, `--version` and `--folder`. `--no-start` writes the folder without applying; `--unattended` asks no question and applies without confirmation.

Setup keeps the OpenTofu state, which contains the deployment's passwords and keys, in a private, versioned S3 bucket of the account (`spyria-state-<account>-<region>`), written as `state.tf.json` in the folder, so the upgrade job and any machine running setup apply the same state. A backend you declare yourself in another file, like `backend.tf`, is kept instead; then Spyria upgrades from setup only.

## DNS

Setup prints two records to create at the DNS provider of the hostname, whichever it is (Cloudflare, your registrar, Route 53…):

| Name | Type | Value |
|---|---|---|
| the hostname | `CNAME` | the load balancer, `spyria-….elb.amazonaws.com` |
| `_<token>.<hostname>` | `CNAME` | `_<token>.acm-validations.aws`, which proves to ACM that you own the hostname |

- **DNS only:** in Cloudflare, set both to **DNS only**, not proxied: ACM issues the certificate only once they point straight at AWS.
- **Keep both as long as Spyria runs.** ACM checks the validation CNAME again at every automatic renewal: deleting it after the install makes the next renewal fail, and HTTPS stops when the certificate expires.
- **Use a subdomain**, such as `spyria.example.com`: a CNAME at the bare domain (`example.com`) needs a DNS provider that flattens it, such as Cloudflare.
- **CAA records:** if the domain has any, one must allow `amazon.com`.

## After setup

Setup waits, in this order:

1. **The records in public DNS**, up to 30 minutes. It asks public resolvers every 15 seconds until both records answer with their values.
2. **The certificate**: it applies again with `binds_hostname = true`, which waits until ACM issues the certificate (usually a few minutes once the records resolve), then serves HTTPS with it.
3. **HTTPS**, up to an hour, until `https://<hostname>` answers.
4. **The setup link**, which it prints and offers to open. The link creates the first workspace, once.

### Getting the setup link later

If setup stopped before the link (you closed the terminal or pressed Ctrl-C, the DNS wait ran out, or HTTPS took longer than the hour), run it again:

```sh
spyria setup --cloud aws
```

Press Enter at each question to keep the saved answer. It changes nothing when the answers have not changed, picks up the waits where they stopped, then prints the setup link and offers to open it. Once the first workspace exists, it says so and prints the address instead. For a folder other than `~/spyria-aws`, run it inside that folder or add `--folder`.

- **The DNS wait ran out** (`The records are not in public DNS yet`): check each record's name and value at your DNS provider, that it is not proxied and that it is in the domain's zone; `dig +short CNAME <name> @1.1.1.1` shows what public DNS answers. Then run the command again.
- **The HTTPS wait ran out** (`https://<hostname> does not answer yet`): the certificate is still being issued; ACM shows its status in the console, under Certificate Manager. Run the command again later.

With `--unattended`, setup does not wait: it prints the records, the command to run once they exist (`spyria setup --cloud aws --bind-hostname yes`), and the setup link.

## Upgrades

- A workspace admin upgrades from **Upgrade to …**, next to the version at the bottom of the sidebar: the server starts the upgrade job, an ECS task of the `spyria-updater` image whose role has `AdministratorAccess`, which applies the new release's root module and modules on the same state. It takes them only from the release's OpenTofu bundle (`spyria-tofu.json`), after cosign verifies that the Publish workflow signed the release checksums and the bundle matches its checksum. Spyria is unavailable for a few minutes; a failed job leaves the old release running, and its log is in the CloudWatch log group `/spyria/services`, under `upgrade`.
- The server may start that job, through `ecs:RunTask` on that task definition. A server that is taken over could start it with another command and act with its rights ([decision 0043](../decisions/0043-upgrades-from-the-app.md)).
- Migrations only go forward: to go back after a migration that broke data, restore the database to a point in time before the upgrade.
- `spyria setup --cloud aws --version <new version>` upgrades the control plane and keeps every other answer. Run without `--version`, setup follows a version upgraded from the app.
- Running `spyria setup --cloud aws` again uses the folder's `terraform.tfvars` as defaults (`-` removes an optional answer) and applies the changes, keeping your own variables there.

### Updating runtime host VMs

Upgrades never replace runtime host VMs; they keep their pairing and runtimes. They show **Update available** in Workspace settings, where **Update now** updates them from Spyria. A host older than the release that brought **Update now** updates once with the command shown under it; so does a host that refuses with a reason. The hosts accept no inbound traffic: to run the command, install the AWS CLI's Session Manager plugin, open a shell with the `runtime_host_access_command` setup prints (`aws ssm start-session`), run `sudo -i`, then paste the command.

## What it runs

- **Server:** ECS Fargate on Graviton (ARM), one task, migrations in an init container.
- **HTTPS:** an Application Load Balancer with a P-384 ACM certificate, and a 1-hour idle timeout. It drops header fields that are not valid HTTP. It accepts TLS 1.3 only, with the CNSA 2.0 policy: AES-256, ML-KEM-1024, and P-384 for clients without ML-KEM-1024, which today includes browsers ([decision 0041](../decisions/0041-cnsa-2-for-tls-and-hashes.md)). Until the certificate is issued, port 80 forwards only the liveness check (`/health/live`), which ECS needs to attach the server, and redirects everything else to HTTPS.
- **zero-cache and gateway:** Fargate tasks on Graviton reached through Cloud Map, never public.
- **Postgres:** RDS Postgres 18 on gp3 storage in private subnets, with deletion protection; snapshots keep its tags. It serves a certificate from the P-384 authority `rds-ca-ecc384-g1` and accepts TLS 1.3 only.
- **Secrets:** Secrets Manager.
- **Runtime host:** an EC2 (Graviton) VM, IMDSv2 with a hop limit of 1. Its runtimes cannot reach the metadata endpoint or private ranges.
- **zero-cache replica:** 40 GiB at every size, with no limit on its first sync.
- **Tags:** every resource carries `spyria:deployment = spyria`, for cost reports and cleanup.

## Good to know

- **The first start takes a few minutes:** zero-cache waits for the migrations, then copies the database before Spyria answers.
- **Health checks:** the load balancer uses `GET /health/live` (the process and its database), not `/health`, which also fails while zero-cache rebuilds or the gateway restarts ([operations](./operations.md#health)).
- **Client addresses:** `SPYRIA_TRUSTED_PROXY=x-forwarded-for:1` makes rate limits key on the client's address, not the load balancer's.

## Removing it

```sh
spyria remove --cloud aws
```

It asks you to type the hostname (`--yes` skips the question), then deletes every resource setup made, and nothing else in the account. It takes about 20 minutes. If it stops, run it again: it picks up where it stopped.

1. It turns off the database's deletion protection and runs `tofu destroy`.
2. It deletes the database's final snapshot, `spyria-final`, once RDS has finished it. With `--keep-backups`, the snapshot stays until you delete it in RDS, or until a later `spyria remove --cloud aws` without it, which asks first.
3. It deletes the deployment's state from the state bucket `spyria-state-<account>-<region>`, then the bucket if no other deployment of the account and region keeps its state there.

What stays:

- the deployment's secret, for its 7-day recovery window;
- the DNS records you created at your DNS provider;
- the folder, with your answers in `terraform.tfvars`, and the tools setup fetched in `~/.spyria/tools/`.

## Without the spyria tool

The configuration uses two modules in [`deploy/tofu/modules/aws`](../../deploy/tofu/modules/aws):

- `control-plane`: the server, zero-cache, the model gateway and a managed Postgres, behind AWS's HTTPS. It needs no Docker; runtimes never run on it.
- `runtime-host`: a VM running `spyria-host`, which dials out to the control plane.

1. Copy [`deploy/tofu/examples/aws`](../../deploy/tofu/examples/aws).
2. Replace each `source = "../../modules/…"` with `github.com/Camil-H/spyria//deploy/tofu/modules/…?ref=v<version>`.
3. Set the variables. The example declares every input below except `images`, which you add to the `control_plane` module block. Apply this configuration with `tofu` from then on: `spyria setup --cloud` rewrites `main.tf` and would drop it.
4. Run `tofu init` and `tofu apply` with OpenTofu 1.10 or later, create the records of `tofu output dns_records` ([DNS](#dns)), then set `binds_hostname = true` and apply again: it waits until ACM issues the certificate. `tofu output -raw setup_link` prints the setup link.

Each service carries a digest of its secrets, so applying a changed secret restarts the services in the same apply.

| Input | Meaning |
|---|---|
| `hostname` | Public hostname of Spyria. |
| `spyria_version`, `images` | Release of the published images, and the registry of a fork's own images. |
| `binds_hostname` | `false` until the records of `dns_records` exist; `true` waits until ACM issues the certificate, then serves HTTPS with it. |
| `google_client_id` and `_secret`, `microsoft_client_id` and `_secret` | Optional account providers: a Google OAuth client and a Microsoft app for any organization and personal accounts, with the redirect URI `https://<hostname>/auth/callback`. |
| `oidc_issuer`, `oidc_client_id`, `oidc_client_secret` | Optional account provider of any other OIDC provider, all three or none. |
| `mail_from`, `smtp_url` | Optional email sending, both or none: the from address, such as `Spyria <no-reply@example.com>`, and an `smtp://` or `smtps://` URL with its login (sensitive). Lets Spyria email a sign-in code to external guests; any SMTP service works: Resend, Amazon SES, SendGrid or your organization's own. |
| `size` | `small`, `medium` or `large`: CPU and memory of the server and zero-cache, and the database's class; for a runtime host, about 6, 14 or 30 runtimes at once. Changing it restarts the runtime host VMs, stopping their running runtimes until the next prompt. |

| Output | Meaning |
|---|---|
| `origin_url` | Where Spyria answers. |
| `setup_link` | Creates the first workspace, once (sensitive). |
| `install_host_claim_url` | Pairs a runtime host with the first workspace, once (sensitive). Further hosts, each with its own `host_name`, take the claim URL of **Add runtime host**. |
| `dns_records` | The records to create at the DNS provider of the hostname ([DNS](#dns)). |
