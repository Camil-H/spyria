# Install on AWS

## What you need

- [OpenTofu](https://opentofu.org/docs/intro/install/).
- The [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), 2.32 or later. Setup signs you in with it when you are not: `aws sso login` when your profile uses IAM Identity Center, `aws login` otherwise.
- `AdministratorAccess`, or `PowerUserAccess` with `IAMFullAccess`, since the module creates IAM roles.
- A Route 53 zone for the hostname, or an issued ACM certificate for it in the chosen region.

## Run the installer

```sh
curl -fsSL https://spyria.dev/install | SPYRIA_SKIP_SETUP=1 sh
spyria setup --cloud aws
```

Setup asks for:

1. The hostname, such as `spyria.example.com`, and the size: `small`, `medium` or `large` (about 6, 14 or 30 runtimes at once).
2. The AWS region (default `eu-west-1`).
3. The Route 53 zone id of the hostname, or, without one, the ARN of an issued ACM certificate for it.
4. Email, optional: a from address, and an SMTP URL with its login, from `SPYRIA_SETUP_SMTP_URL` or a hidden prompt. It lets Spyria email a sign-in code to external guests.

Every question is also a flag (`spyria --help`); `--unattended` asks nothing.

It writes `~/spyria-aws` (`main.tf`, the release's checked modules and `terraform.tfvars`, readable by you only), runs `tofu apply`, then prints any DNS records to create and the setup link.

The OpenTofu state, which holds the deployment's secrets, is kept in a private S3 bucket of the account (`spyria-state-<account>-<region>`), so any machine running setup, and the upgrade job, use the same one.

## After setup

Create the DNS record setup prints, if any. In Cloudflare, set it to **DNS only**.

Setup then waits until the records are in public DNS (up to 30 minutes), waits until `https://<hostname>` answers (up to an hour while the certificate is issued) and offers to open the setup link, which creates the first workspace. Stopped or timed out, `spyria setup --cloud aws` picks up from there. With `--unattended`, setup does not wait: it prints the records and the setup link (`tofu output -raw setup_link`).

## Upgrades

From **Upgrade to …** next to the version at the bottom of the sidebar (workspace admins), or `spyria setup --cloud aws --version <new version>`.

## What it runs

- **Server:** ECS Fargate on Graviton (ARM), one task, migrations in an init container.
- **HTTPS:** an Application Load Balancer with a P-384 ACM certificate, and a 1-hour idle timeout. It drops header fields that are not valid HTTP. It accepts TLS 1.3 only, with the CNSA 2.0 policy: AES-256, ML-KEM-1024, and P-384 for clients without ML-KEM-1024, which today includes browsers ([decision 0041](../decisions/0041-cnsa-2-for-tls-and-hashes.md)). A certificate you bring with `certificate_arn` should be P-384 too.
- **zero-cache and gateway:** Fargate tasks on Graviton reached through Cloud Map, never public.
- **Postgres:** RDS Postgres 18 on gp3 storage in private subnets, with deletion protection; snapshots keep its tags. It serves a certificate from the P-384 authority `rds-ca-ecc384-g1` and accepts TLS 1.3 only.
- **Secrets:** Secrets Manager.
- **Runtime host:** an EC2 (Graviton) VM, IMDSv2 with a hop limit of 1. Its runtimes cannot reach the metadata endpoint or private ranges.
- **zero-cache replica:** 40 GiB at every size, with no limit on its first sync.
- **Tags:** every resource carries `spyria:deployment = spyria`, for cost reports and cleanup.

## Good to know

- **The first start takes a few minutes:** zero-cache waits for the migrations, then copies the database before Spyria answers.
- **Running setup again** uses the folder's `terraform.tfvars` as defaults (`-` removes an optional answer) and applies the changes, keeping your own variables there. Run without `--version`, it follows a version upgraded from the app.
- **Migrations only go forward:** to go back after a migration that broke data, restore the database to a point in time before the upgrade.
- **A shell on the runtime host VM**, for a host that **Update now** cannot update: install the AWS CLI's Session Manager plugin, run the command `tofu output -raw runtime_host_access_command` prints in `~/spyria-aws`, then `sudo -i`.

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
- a Route 53 zone you created for the hostname;
- the folder, with your answers in `terraform.tfvars`.

## Without the spyria tool

The configuration uses two modules in [`deploy/tofu/modules/aws`](../../deploy/tofu/modules/aws):

- `control-plane`: the server, zero-cache, the model gateway and a managed Postgres, behind AWS's HTTPS. It needs no Docker; runtimes never run on it.
- `runtime-host`: a VM running `spyria-host`, which dials out to the control plane.

1. Copy [`deploy/tofu/examples/aws`](../../deploy/tofu/examples/aws).
2. Replace each `source = "../../modules/…"` with `github.com/Camil-H/spyria//deploy/tofu/modules/…?ref=v<version>`.
3. Set the variables. The example declares every input below except `images`, which you add to the `control_plane` module block. Apply this configuration with `tofu` from then on: `spyria setup --cloud` rewrites `main.tf` and would drop it.
4. Run `tofu init` and `tofu apply`; `tofu output -raw setup_link` prints the setup link.

Setup writes its state backend to `state.tf.json` in the folder. A backend you declare yourself in another file, like `backend.tf`, is kept instead; then Spyria upgrades from setup only.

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
