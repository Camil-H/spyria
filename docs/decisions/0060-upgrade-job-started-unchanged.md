# 0060. The server rings for a cloud upgrade; the job runs as it is defined

Amends [decision 0043](0043-upgrades-from-the-app.md) (the server starts the cloud upgrade job directly, with the version to apply) and the reasoning of [decision 0051](0051-hosts-created-by-the-instance.md) (a server that is taken over can already start the upgrade job).

## Context

The cloud upgrade job runs with admin rights over the account, subscription or project, because it applies the whole install with OpenTofu. Decision 0043 let the server start it directly, with the version as an argument. The permission that starts the job also changes what it runs: on AWS, `ecs:RunTask` overrides its command and environment; on Google Cloud, `roles/run.developer` overrides its arguments and environment; on Azure, starting a Container Apps job takes a whole template, image included. An environment such as `TF_VAR_images` alone made the job deploy images of another registry. A server that was taken over therefore held the job's admin rights, which 0043 accepted and named the fix for: a queue the cloud reads, with the job unchanged.

## Decision

- **The server only asks; the cloud starts the job exactly as OpenTofu defined it.**
  - **AWS:** the server puts an `Upgrade requested` event on the install's own EventBridge bus (`events:PutEvents` on that bus alone). A rule on the bus runs the upgrade task with fixed input, through a role only EventBridge can assume, once, without retries. The server's role no longer runs the task or passes its roles.
  - **Google Cloud:** the services account gets a custom role on the job with `run.jobs.run` and read access to its executions, and not `run.jobs.runWithOverrides`. The server runs the job with an empty request.
  - **Azure:** a Logic App workflow, with a single HTTP action, starts the job with no template, under its own identity, which may only start that job. The server may only fetch the URL of the workflow's trigger (`listCallbackUrl`) and read the job. It cannot change the workflow or the job.
- **The job applies the latest stable release, signed by the Publish workflow.** It takes no version from the server, which cannot pass one. **Upgrade to …** already offers only that release, and the job still refuses anything not newer than what runs.
- **The server asks only for the latest release.** It refuses any other version, and refuses while it cannot tell which release is the latest, so the audit log records the version the job applies. An install whose release check is off (`SPYRIA_RELEASE_CHECK=off`) upgrades from `spyria upgrade` or `spyria setup --cloud` only.
- **Each request is recorded.** `spyria_upgrade_requests` keeps the version asked for, the version it upgrades from and the time, for every upgrade a workspace admin starts. It is an instance table without `workspace_id`, like `operator_log`: an upgrade concerns the whole instance, and whether one is under way has to be the same for every workspace. It holds no content and nothing about a person; the workspace's audit log keeps who asked. The server takes a lock, checks that no upgrade is under way, asks the cloud, then records the request and the audit event, all in one transaction: two admins who click at once send one request, and a request the cloud refuses leaves neither a record nor an audit event.
- **The status comes from the latest request and the job's executions.** An execution started since the request is that upgrade, with the request's versions. Until one starts, the upgrade shows as running for 5 minutes, then as failed with where to look: the failed invocations of the EventBridge rule on AWS, the run history of the workflow on Azure, the job's executions on Google Cloud. EventBridge drops the event after a minute and the workflow does not retry, so a request never starts the job later than that, and another upgrade may then be asked for. Executions from before the first request, such as those of `spyria setup`, are not reported.

## Consequences

- A server that is taken over can start an official upgrade sooner than planned, as on Compose, and no longer act with the job's rights. It keeps the rights of decision 0051 over the hosts it creates.
- The job's own rights stay admin of the account, subscription or project: it creates the install's roles, so narrower rights would still let it grant itself the rest.
- A release published between the click and the job's start is the one applied.
- `spyria_upgrade_requests` is a fifth table without `workspace_id`, after `users`, `account_identities`, `workspace_links` and `operator_log`; the gates checking `workspace_id` name it as an instance table. The purge leaves it.
- An install gets the change with its next upgrade, which an existing job applies as before.
