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
- The region: a Google Cloud region such as `us-central1`, as `gcloud compute regions list` names it.
- Email, optional, which lets Spyria email a sign-in code to [external guests](#external-guests):
  - a from address, such as `Spyria <no-reply@example.com>`;
  - an SMTP URL with its login, such as `smtps://user:password@host:465`, also read from `SPYRIA_SETUP_SMTP_URL`.

Setup then prints the DNS record to add at your DNS provider ([DNS](#dns)). Once it detects it in public DNS, Spyria goes live at `https://<hostname>`.

In the folder `~/spyria-gcp`, it writes:

- `main.tf`, the OpenTofu configuration;
- `tofu/`, the release's modules;
- `terraform.tfvars`, your answers, readable by you only.

Every question is also a flag (`spyria --help`): `--hostname`, `--size`, `--project`, `--region`, `--mail-from`, `--version` and `--folder`. `--no-start` writes the folder without applying.

## External guests

External guests, people outside the workspace's own sign-in provider such as a contractor or a client, sign in either way:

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
- **The state is locked** (`The OpenTofu state is locked by …`): an earlier run stopped while it held the lock, or another one still runs. Setup names who took the lock and when. If it was this machine and no OpenTofu runs here anymore, setup offers to release it, or prints the exact `force-unlock` command when run with `--unattended`. It never releases a lock taken on another machine or by an upgrade started from Workspace settings: wait for that run to finish.
- **HTTPS did not answer** (`https://<hostname> does not answer yet`): the certificate is still being issued; `gcloud compute ssl-certificates list` shows its status. Run the command again later.

### More workspaces

Setup asks whether this Spyria serves **one organization** (the default of a first setup), which holds a single workspace, or **several** (`--organizations`, the variable `organizations`, [decision 0049](../decisions/0049-one-organization-or-several.md)). Serving several, signing in never creates a workspace: for each other organization, print a link that creates one workspace, once, within 7 days, and send it to its first Admin:

```sh
spyria workspace-link --cloud gcp
```

Run it in the folder of the setup, or add `--folder`. Add `--note 'Umbrella Corp'` to say whom it is for, and `--list` instead to see the links printed. To revoke a link before it is used, run `spyria workspace-link --revoke '<link>'`. To list the workspaces, or remove a client's, run `spyria workspaces --cloud gcp` or `spyria workspace-remove <id> --cloud gcp`; `workspace-suspend` and `workspace-resume` keep a client out and let them back in, and `operator-log` lists what was done ([operations](./operations.md#workspaces-on-this-spyria)). An install set up before workspace links needs `spyria setup --cloud gcp` once first. The runtime host VM serves the first workspace only. Any workspace, the first included, can add hosts of its own with **Add runtime host** › **Hosted by Spyria** in **Workspace settings › Runtimes**: each is a VM of this Google Cloud project in the install's region, up to `created_hosts` per workspace (1 by default, [decision 0051](../decisions/0051-hosts-created-by-the-instance.md)). It is offered only with the upgrade job, that is when setup keeps the state in Google Cloud ([Upgrades](#upgrades)); otherwise, or past the limit, **Add runtime host** only adds a host on a machine you provide.

## Upgrades

- Once Spyria's repository is private, sign in with the GitHub CLI first ([operations](./operations.md#releases-in-a-private-repository)).
- On an instance serving one organization (`organizations = "one"`), a workspace admin upgrades from **Upgrade to …**, next to the version at the bottom of the sidebar; on one serving several, the operator upgrades with `spyria setup --cloud`, since an upgrade concerns every workspace. Spyria is unavailable for a few minutes; a failed upgrade leaves the old release running, and its log is in Cloud Logging, under the upgrade job.
- Setup keeps the OpenTofu state, which contains the deployment's passwords and keys, in a private, versioned Cloud Storage bucket of the project (`<project>-spyria-state`), and stops if a bucket of that name belongs to another project; the backend is written as `state.tf.json` in the folder, so the upgrade job and any machine running setup apply the same state. A backend you declare yourself in another file, like `backend.tf`, is kept instead; then Spyria upgrades from setup only.

### Updating runtime host VMs

Upgrades never replace runtime host VMs; they keep their pairing and runtimes. They show **Update available** in Workspace settings, where **Update now** updates them from Spyria.

When a host cannot update from Spyria (it is older than the release that brought **Update now**, or it refuses with a reason), Workspace settings shows a command to run on the host instead. The hosts have no public address, so open a shell on them through Identity-Aware Proxy:

1. Make sure your account has the roles IAP-secured Tunnel User and Compute OS Admin Login on the project.
2. Run the `runtime_host_access_command` setup prints (`gcloud compute ssh --tunnel-through-iap …`).
3. Run `sudo -i`, then paste the command.

## What it runs

- **Server:** Cloud Run, one always-allocated instance with session affinity. It has no run.app address, so only the load balancer reaches it. Migrations run before the server in its container.
- **Images:** pulled through an Artifact Registry mirror of ghcr.io, which Cloud Run cannot pull from. The mirror keeps the 3 latest versions of each image and deletes older ones after 30 days.
- **HTTPS:** a global HTTPS load balancer with a managed certificate.
- **zero-cache and gateway:** containers beside the server in its Cloud Run service, reached on localhost only, since Cloud Run counts any VM of the project, runtime hosts included, as internal.
- **Postgres:** Cloud SQL Postgres 18, private address only, with deletion protection.
- **Sizes:** `small` gives the server's Cloud Run instance 2 vCPU in all (1 for the server, half for zero-cache, a quarter each for the gateway and its configuration) and a 1 vCPU, 3.75 GB database that allows 200 connections; `medium` and `large` give 6 and 8 vCPU and databases of 4 and 8 vCPU. Changing the size, or upgrading a `small` deployment to the release that resized it, restarts the database: a minute or two without service.
- **Secrets:** Secret Manager.
- **Created hosts:** Compute Engine VMs that Spyria starts from the deployment's instance template for the workspaces that create a host, named `spyria-created-…`. They are not in the OpenTofu state, carry the labels `spyria-created-host`, `spyria-workspace` and `spyria-host`, and run with no service account. The server may change only instances and disks whose name starts with `spyria-created-`.
- **Runtime host:** a Compute Engine VM without a public address, reaching the internet through Cloud NAT. Its runtimes cannot reach the VM's metadata endpoint (`169.254.169.254`, which hands out the VM's Google Cloud credentials) or private address ranges (such as `10.0.0.0/8` and `192.168.0.0/16`, where the database and the internal services are).
- **zero-cache replica:** an in-memory volume of 2, 5 and 8 GiB by size; its first sync may take up to 10 minutes, Cloud Run's maximum.

## Good to know

- **zero-cache waits for the migrations** to create its publication and let its role replicate: it waits for the server and the gateway's configuration beside it.
- **The project's `default` network:** setup deletes it and its firewall rules, open to the internet, which Google creates with the Compute API and Spyria does not use. It keeps them when a VM of the project uses that network.
- **Health checks:** the platform uses `GET /health/live` (the process and its database), not `/health`, which also fails while zero-cache rebuilds or the gateway restarts ([operations](./operations.md#health)).

## Removing Spyria

```sh
spyria remove --cloud gcp
```

It asks you to type the hostname, then deletes every resource setup made. It takes one to three hours, since Google releases the network only late. It waits until the end; if it stops, run it again: it picks up where it stopped.

1. It stops the server, then deletes the VMs Spyria created for workspaces (`spyria-created-…`, with their disks) and waits until they are gone.
2. It turns off the database's deletion protection. The database's backups go with it; with `--keep-backups`, Cloud SQL keeps them and takes a final one, until you delete them.
3. It destroys everything but the network and the APIs it depends on.
4. It deletes the network's peering with Cloud SQL, which Google keeps in use for a while after the database is deleted (up to an hour).
5. It waits until Google releases the Cloud Run addresses `serverless-ipv4-…` of the network, one to two hours after the services are deleted (up to three hours), then destroys the network.
6. It deletes the deployment's state from the state bucket `<project>-spyria-state`, then the bucket if no other deployment keeps its state there.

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
| `organizations` | `one`: a single workspace, the one the setup link creates; `several` (the default of a configuration written before this variable): each organization gets its workspace from `spyria workspace-link`. Setup writes the answer. |
| `billing` | `off` (the default): every workspace has every feature and no limit. `stripe`: this Spyria sells the Starter and Team plans to each organization through your Stripe account ([decision 0053](../decisions/0053-plans-and-billing.md)); it needs `organizations = "several"` and the Stripe and runtime hours settings below, all checked before anything is applied. Prepare Stripe as the [billing steps of the install guide](install.md#billing) say; among them, in the billing settings for subscriptions and invoices, set the invoice finalization grace period to 72 hours, so the daily report of a month's last runtime hours, sent after the month closes, still lands on that month's invoice. `--billing` sets it, and setup keeps it. |
| `stripe_secret_key`, `stripe_webhook_secret` | With `stripe`, both sensitive: the secret key of the Stripe account (`sk_`, or a restricted key `rk_`) and the signing secret (`whsec_`) of its webhook endpoint at `https://<hostname>/api/billing/webhook`, which sends the checkout, subscription and invoice events. Setup reads them from `SPYRIA_SETUP_STRIPE_SECRET_KEY` and `SPYRIA_SETUP_STRIPE_WEBHOOK_SECRET`, or asks for them, and keeps them in Secret Manager. |
| `stripe_team_monthly_lookup_key`, `stripe_team_yearly_lookup_key` | With `stripe`: the lookup keys of the monthly and yearly Team prices in Stripe (`--stripe-team-monthly-lookup-key`, `--stripe-team-yearly-lookup-key`). |
| `stripe_runtime_small_lookup_key`, `stripe_runtime_medium_lookup_key`, `stripe_runtime_large_lookup_key` | With `stripe`: the lookup keys of the metered prices of an hour of each runtime size, for the hours beyond what the workspace includes (`--stripe-runtime-small-lookup-key`, `--stripe-runtime-medium-lookup-key`, `--stripe-runtime-large-lookup-key`). In Stripe, create a meter for each size that sums seconds, and on it a monthly metered price for an hour of that size, with a lookup key: per second with a decimal unit amount, or per hour with the quantity divided by 3600. |
| `runtime_hours_small`, `runtime_hours_medium`, `runtime_hours_large` | With `stripe`: the hours of each runtime size a Team workspace includes each month, whatever its seats, a number from 0 such as 40 or 7.5 (`--runtime-hours-small`, `--runtime-hours-medium`, `--runtime-hours-large`). |
| `runtime_trial_days` | With `stripe`, optional: how many days of those monthly hours the Team trial includes, a whole number from 0; 7 when unset (`--runtime-trial-days`). |
| `enterprise_url` | Optional: an `https:` URL or a `mailto:` address where members ask about the Enterprise plan. Workspace settings mark each Enterprise feature "Enterprise Plan feature. Upgrade." and link the word Upgrade to it; without it, the notice has no link. `spyria setup` reads it from `SPYRIA_ENTERPRISE_URL`. |
| `terms_url`, `privacy_url` | Optional, both or none: the `https:` URLs of your Terms of Service and Privacy Policy. With billing on, the creation of a free workspace links both and requires accepting them, and the instance records the acceptance ([decision 0057](../decisions/0057-self-serve-sign-up.md)). `spyria setup` reads them from `SPYRIA_TERMS_URL` and `SPYRIA_PRIVACY_URL`. |
| `created_hosts` | How many hosts each workspace may create with **Hosted by Spyria**: 1 by default. At 0 no workspace creates another, and Spyria still stops, starts and deletes those already created. Only with the upgrade job; without it, no workspace creates hosts. |
