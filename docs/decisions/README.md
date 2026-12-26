# Decision records

Each record states one decision: the context that called for it, what was decided, and its consequences (and the alternatives considered, when there were real ones). A record is never rewritten to describe a different decision; a later decision that replaces it gets a new number and links back.

| # | Decision |
|---|---|
| [0001](0001-postgres-source-of-truth.md) | Postgres is the source of truth, the event store and the job queue (amended by 0054) |
| [0002](0002-zero-for-ui-websocket-for-tokens.md) | Zero syncs UI state; agent tokens stream over a WebSocket |
| [0003](0003-bounded-contexts.md) | Bounded contexts with inward-pointing layers |
| [0004](0004-members-keys-through-a-gateway.md) | Members bring their own model keys, through one gateway |
| [0005](0005-runtime-hosts-dial-out.md) | Runtime hosts dial out (amended by 0051 and 0053) |
| [0006](0006-own-agent-process.md) | Spyria's own agent process, with Pi for API-key chats |
| [0007](0007-subscriptions-on-the-members-machine.md) | Subscription harnesses run on the member's own machine |
| [0008](0008-one-model-per-session.md) | One model per session, chosen at the first prompt |
| [0009](0009-agent-acts-as-the-owner.md) | The agent acts as the chat owner; guests get the intersection (tools amended by 0033) |
| [0010](0010-permissions-as-sets.md) | Permissions are checked; roles are stored sets of them (amended by 0045) |
| [0011](0011-publishing-through-server-side-bundles.md) | Publishing goes through server-side bundles |
| [0012](0012-per-workspace-sso.md) | Per-workspace SSO (amended by 0029 and 0035) |
| [0013](0013-removed-members-chats-freeze.md) | A removed member's chats freeze and can be transferred |
| [0014](0014-hard-stop-budgets.md) | Budgets are a hard stop at the relay (amended by 0038) |
| [0015](0015-opentelemetry-and-json-logs.md) | OpenTelemetry traces and JSON logs |
| [0016](0016-deployment-name-prefix.md) | A deployment name prefixes every Docker object |
| [0017](0017-one-compose-file-one-origin.md) | One Compose file and one origin |
| [0018](0018-tests-on-their-own-stack.md) | Tests run on their own Postgres, with fakes for everything external |
| [0019](0019-business-source-license.md) | Business Source License with a member threshold (amended by 0046, superseded by 0062) |
| [0020](0020-instance-sign-in-apps.md) | One-click Google and Microsoft sign-in through the apps of the instance (amended by 0029) |
| [0021](0021-ci-on-github-actions-through-develop.md) | CI on GitHub Actions, with `main` fed from a tested `develop` |
| [0022](0022-no-screenshot-baselines.md) | No screenshot baselines; reviewers judge the looks |
| [0023](0023-gateway-keys-serve-tools-without-model-keys.md) | Every member's gateway key serves tools, with or without a model key |
| [0024](0024-typed-actors-on-events.md) | Events record a typed actor and the member it acts for (amended by 0055) |
| [0025](0025-dev-loop.md) | Quality gates: server-run steps between the agent's turns (amended by 0058 and 0059) |
| [0026](0026-published-images-one-entry-point.md) | Published, signed images per version; the server is the one entry point and forwards `/zero` |
| [0027](0027-join-by-invited-address.md) | Who can join: by email domain or by invited address (superseded by 0029) |
| [0028](0028-generic-oidc-must-confirm-addresses.md) | A generic OIDC provider must confirm the address it returns, with no per-workspace exception (amended by 0042) |
| [0029](0029-account-sign-in-and-workspace-sso.md) | Sign in with an account; a workspace may enforce its own SSO (amended by 0035, 0045 and 0048) |
| [0030](0030-workspace-tools-catalogue.md) | Tools come from a per-workspace catalogue, signed in to by each member or through one shared login (access revised by 0031) |
| [0031](0031-tool-access-levels-and-approvals.md) | Tools are granted per role at a level, after an admin confirms what each tool does, and members choose their approvals (approvals amended by 0033 and 0056, access by 0036) |
| [0032](0032-runtimes-kept-ready-and-setup-snapshots.md) | Runtimes kept ready and setup snapshots per repository |
| [0033](0033-tools-on-the-prompters-account.md) | The agent calls tools with the prompter's own account, and GitHub's tools are granted like the catalogue's (access amended by 0036) |
| [0034](0034-catalogue-tools-found-not-declared.md) | Catalogue tools are found when needed instead of declared on every call: code mode for Pi, per-chat switches and the spyria command |
| [0035](0035-domain-claims.md) | A workspace may claim its organization's email domains, proven by DNS (amended by 0045, 0048 and 0049) |
| [0036](0036-tool-access-per-role-only.md) | Tool access is set per role only |
| [0037](0037-a-browser-per-member-next-to-the-runtime.md) | Each member gets a real browser of their own, next to the chat's runtime |
| [0038](0038-budgets-per-role-and-period.md) | AI budgets are set per role, for each day, week and month |
| [0039](0039-known-identities-and-one-entry-per-sign-in-app.md) | Workspaces sharing a sign-in app share one entry (its known-identity rule replaced by 0042) |
| [0040](0040-the-browser-is-the-agents-browser.md) | The streamed browser is the agent's browser, not a browser to watch videos in |
| [0041](0041-cnsa-2-for-tls-and-hashes.md) | TLS and hashes follow CNSA 2.0 wherever Spyria chooses them |
| [0042](0042-generic-oidc-trusts-an-unstated-confirmation.md) | A generic OIDC provider is trusted unless it says the address is not confirmed |
| [0043](0043-upgrades-from-the-app.md) | Upgrades start from the app, and the server only asks (amended by 0051 and 0061) |
| [0044](0044-projects-per-person.md) | Projects belong to one person, and each participant files a chat in their own |
| [0045](0045-external-guests.md) | External guests reach only their chats, and may sign in to a workspace enforcing SSO with an account |
| [0046](0046-revenue-or-headcount-threshold.md) | Free production use below USD 1 million in revenue or 5 employees (superseded by 0062) |
| [0047](0047-mobile-is-the-responsive-web-app.md) | Mobile is the responsive web app, one screen at a time, with no native app in v1 |
| [0048](0048-workspaces-created-by-operator-link.md) | Workspaces are created by an operator link (amended by 0049, 0050, 0052 and 0053) |
| [0049](0049-one-organization-or-several.md) | An instance serves one organization or several |
| [0050](0050-operator-view-and-offboarding.md) | The operator sees workspace metadata and offboards a workspace (amended by 0051 and 0052) |
| [0051](0051-hosts-created-by-the-instance.md) | A cloud install creates a runtime host for any workspace that asks (amended by 0053 and 0061) |
| [0052](0052-workspace-suspension-and-operator-log.md) | The operator suspends a workspace, and keeps a log that outlives it (amended by 0057) |
| [0053](0053-plans-and-billing.md) | A hosted instance sells plans per workspace, billed by the day through Stripe (amended by 0057) |
| [0054](0054-history-retention.md) | A workspace keeps its history for a period: hidden when it ends, deleted 7 days later |
| [0055](0055-slack-import.md) | Enterprise workspaces import a Slack export |
| [0056](0056-always-allow-from-the-approval-card.md) | A tool is always allowed from its approval card, and each kind of tool has one approval choice (amends 0031) |
| [0057](0057-self-serve-sign-up.md) | Self-serve sign-up starts from a link, accepts the operator's terms, and is limited per address and per instance (amends 0052 and 0053) |
| [0058](0058-several-pull-requests-per-dev-chat.md) | A dev chat works through several pull requests, one branch at a time (amends 0025, amended by 0059) |
| [0059](0059-wake-on-review.md) | A review that requests changes wakes the dev chat (amends 0025 and 0058) |
| [0060](0060-direct-messages.md) | Direct messages are channels with a third visibility, out of every agent's reach |
| [0061](0061-upgrade-job-started-unchanged.md) | The server rings for a cloud upgrade; the job runs as it is defined (amends 0043 and 0051) |
| [0062](0062-closed-source.md) | Spyria is closed source (supersedes 0019 and 0046) |
