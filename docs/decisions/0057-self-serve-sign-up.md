# 0057. Self-serve sign-up starts from a link, accepts the operator's terms, and is limited per address and per instance

Amends [decision 0053](0053-plans-and-billing.md#self-serve-workspaces) (anyone with an account of the instance creates a free workspace) and [decision 0052](0052-workspace-suspension-and-operator-log.md) (the operator log records the operator's actions).

## Context

With billing on, the sign-in screen already offers **Create a free workspace**. A hosted instance also needs a link that its landing page can send visitors to, a record that each creator accepted the operator's terms, a brake on scripted sign-ups, and a way for the operator to see who signed up and how each workspace came to be. Spyria is also self-hosted software: the terms are the operator's, not Spyria's, so their addresses are settings.

## Decision

- **`/start` opens the creation of a free workspace.** On an instance that offers free workspaces, `https://<host>/start` shows the creation form directly. Someone already signed in is first offered **Open your workspace** (with `?plan=team`, **See the Team plan for your workspace**, which opens its Plan and billing), and sees the form only after choosing **Create another workspace**, since most people need only one. Elsewhere it shows the usual sign-in, or opens the app for someone signed in. The workspace opens once created.
- **`/start?plan=team` shows the Team offer first.** The workspace is still created on Starter, and its new Admin lands on **Workspace settings › Plan and billing**, where the Team plan is offered. Checkout starts only when they choose it. The form carries `plan=team` to the server inside the signed sign-in cookie, with the rest of the creation. The URL holds no token or address.
- **An address that already holds a free workspace is signed in to it.** The refusal of decision 0053 stays, and the screen offers **Open your workspace**, which opens the Starter workspace that address created.
- **The operator's terms are accepted at creation.** With `SPYRIA_TERMS_URL` and `SPYRIA_PRIVACY_URL` set (OpenTofu `terms_url` and `privacy_url`), both `https:` URLs, the form asks to tick "I accept the Terms of Service and the Privacy Policy", each linked. The server refuses a free workspace without that tick, including a creation started before the settings were set. `terms_acceptances` records the creator, the workspace, the time and the two URLs accepted, in the transaction that creates the workspace. The server refuses to start with only one of the two, or with a value that is not an `https:` URL. Without them, the form shows no box and nothing is recorded. The first workspace and workspaces from a workspace link record no acceptance.
- **Free workspaces are limited.** By default each client address may create 3 a day, and the instance 500 a day. The address is the one the rate limits already use (`SPYRIA_TRUSTED_PROXY`). Only a creation that passed every other check counts. Beyond the limit, the creation is refused with a plain reason and a request to try later. The first refusal by the instance cap logs `workspace.free_workspaces_cap_reached` as a warning, once each time the cap is reached. The budgets are kept in memory, like every rate limit: a restart refills them.
- **The server warns when free sign-up cannot work.** With billing on, free workspaces are created only through an account sign-in of the instance (Google, Microsoft or OIDC). When none is configured, the server logs `workspace.free_sign_up_unavailable` as a warning at startup, so the operator sees it before a visitor does.
- **The operator sees sign-ups.** Each free workspace writes a `self_serve_created` entry to `operator_log` with the creator's address and whether they came for Team. `spyria operator-log` shows it as **Created by sign-up**. `spyria workspaces` shows how each workspace was created: **Self-serve** when it has a self-serve creator, **First workspace** for the oldest workspace, and **Workspace link** for the others.

## Consequences

- A landing page links to `/start` or `/start?plan=team` and needs nothing else from the instance.
- Terms acceptances are workspace data: the purge of a workspace erases them with it. The operator log keeps the creator's address after erasure, as it keeps the workspace's name.
- The kind of creation is derived, not stored: if the instance's first workspace is erased, the oldest remaining workspace lists as **First workspace**.
- Changing the terms URLs does not ask existing workspaces to accept again. Each record keeps the URLs its creator accepted.
