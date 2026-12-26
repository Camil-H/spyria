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
- **The server asks only for the latest release.** It refuses any other version, and refuses to start while it does not know the latest release, so the audit log records the version the job applies.
- **Asking waits for the job to start.** The server answers once the cloud shows a new execution of the job. It waits up to a minute, and a cloud that fails to answer meanwhile does not end the wait. If none appears, the admin is told where to look: the rule's failed invocations on AWS, the workflow's run history on Azure, the job's executions on Google Cloud. An admin is never left with an upgrade that silently never began.
- **A request the cloud took counts.** The audit log records it even when the job has not started within the minute, since the cloud may still start it. For 10 minutes after, or until the job starts, the server sends no other request, so the job does not run twice. EventBridge drops the event after a minute and the workflow does not retry, so a request does not start the job later than that. The server keeps this in memory, which holds because a cloud install runs one server.
- **The status comes from the job's executions and the release check.** An upgrade that ran or failed before the latest release was published is not reported against it, since it applied an older one.

## Consequences

- A server that is taken over can start an official upgrade sooner than planned, as on Compose, and no longer act with the job's rights. It keeps the rights of decision 0051 over the hosts it creates.
- The job's own rights stay admin of the account, subscription or project: it creates the install's roles, so narrower rights would still let it grant itself the rest.
- A release published between the click and the job's start is the one applied.
- An install gets the change with its next upgrade, which an existing job applies as before.
