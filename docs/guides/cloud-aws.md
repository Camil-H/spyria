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

Every question is also a flag (`spyria --help`); `--unattended` asks nothing.

It writes `~/spyria-aws` (`main.tf`, the release's checked modules and `terraform.tfvars`, readable by you only), runs `tofu apply`, then prints any DNS records to create and the setup link.

Setup asks for no sign-in app of the whole Spyria, so the first workspace uses its own provider. To let anyone sign in with a Google or Microsoft account, personal ones included, or through another OIDC provider, add its `google_client_id` and `google_client_secret`, `microsoft_client_id` and `microsoft_client_secret`, or `oidc_issuer`, `oidc_client_id` and `oidc_client_secret` to `terraform.tfvars` (redirect URI `https://<hostname>/auth/callback`), then run setup again: it keeps them.

The OpenTofu state, which holds the deployment's secrets, is kept in a private S3 bucket of the account (`spyria-state-<account>-<region>`), so any machine running setup, and the upgrade job, use the same one.

## After setup

1. Create the printed DNS records, if any.
2. Open the setup link and create the first workspace.

## Upgrades

- From **Workspace settings › Spyria version**, or `spyria setup --cloud aws --version <new version>`.
- Spyria is unavailable a few minutes; a failed upgrade leaves the old release running, with its log in CloudWatch under the stream prefix `upgrade`.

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
- **Running setup again** uses the folder's `terraform.tfvars` as defaults (`-` removes an optional answer) and applies the changes, keeping your own variables there. Run without `--version`, it follows a version upgraded from Workspace settings.
- **Migrations only go forward:** to go back after a migration that broke data, restore the database to a point in time before the upgrade.
- **A shell on the runtime host VM**, for a host that **Update now** cannot update: install the AWS CLI's Session Manager plugin, run the command `tofu output -raw runtime_host_access_command` prints in `~/spyria-aws`, then `sudo -i`.

## Removing it

1. Turn off the database's deletion protection: `aws rds modify-db-instance --db-instance-identifier spyria --no-deletion-protection --apply-immediately`.
2. In `~/spyria-aws`, run `tofu destroy`.

What stays:

- the database's final snapshot, `spyria-final`, until you delete it in RDS;
- the deployment's secret, for its 7-day recovery window;
- the state bucket `spyria-state-<account>-<region>`, which other deployments of the account and region may share;
- a Route 53 zone you created for the hostname.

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
| `size` | `small`, `medium` or `large`: CPU and memory of the server and zero-cache, and the database's class; for a runtime host, about 6, 14 or 30 runtimes at once. Changing it restarts the runtime host VMs, stopping their running runtimes until the next prompt. |

| Output | Meaning |
|---|---|
| `origin_url` | Where Spyria answers. |
| `setup_link` | Creates the first workspace, once (sensitive). |
| `install_host_claim_url` | Pairs a runtime host with the first workspace, once (sensitive). Further hosts, each with its own `host_name`, take the claim URL of **Add runtime host**. |
| `dns_records` | The records to create when the module does not manage the DNS zone. |
