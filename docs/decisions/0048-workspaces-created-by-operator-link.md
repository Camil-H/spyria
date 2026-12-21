# 0048. Workspaces are created by an operator link

Amends [decision 0029](0029-account-sign-in-and-workspace-sso.md) (anyone signed in creates a workspace; `account_identities` the one table besides `users` without `workspace_id`) and [decision 0035](0035-domain-claims.md) (anyone signed in with an account creates workspaces freely).

Amended by [decision 0049](0049-one-organization-or-several.md): an instance serving one organization holds one workspace, which no link adds to. Amended by [decision 0050](0050-operator-view-and-offboarding.md): `workspace_links` records a link when it is printed, with an optional note, and the `spyria` tool reaches the server through a signed operator API. Amended by [decision 0052](0052-workspace-suspension-and-operator-log.md): `operator_log` is a fourth table without `workspace_id`. Amended by [decision 0053](0053-plans-and-billing.md): with billing on, anyone signed in with an account creates a Starter workspace without a link.

## Context

Under decision 0029, once the first workspace exists, anyone who signs in with an account provider of the instance creates workspaces, and on an instance without account providers nobody does. Neither suits an instance shared by several organizations, such as a hosted offering serving small ones: each brings its own provider and its own domain, and the operator decides who gets a workspace. Nor does it suit a company's instance, where anyone at the company's provider could create workspaces.

## Decision

- **Nobody creates a workspace without a link from the operator.** The first workspace still needs the setup link, which also pairs the runtime host of a one-machine install with it; a workspace link creates nothing on an instance without a workspace. Every later one needs a workspace link, printed by `spyria workspace-link` (one-machine and `--cloud`, like `spyria setup-link`). Opening it lets one person create one workspace and become its first Admin, through the first-workspace screen. Account sign-in no longer creates workspaces. Workspaces created that way before keep working.
- **A workspace link** is valid 7 days, works once, and can be revoked until used. The `spyria` tool signs it where the operator runs it, from `SPYRIA_TOKEN_SECRET` in `.env` or the OpenTofu state, since on a cloud install it cannot reach the database: an id and an expiry, signed with HMAC-SHA-384 ([decision 0041](0041-cnsa-2-for-tls-and-hashes.md)) under a key derived from that secret. `workspace_links` records a link by its id once it is used or revoked; the link is spent in the transaction that creates its workspace. Revoking takes the link itself, so it needs no other credential: whoever holds a link could use it anyway. Changing `SPYRIA_TOKEN_SECRET` voids every unused link. Self-serve creation, open to anyone who signs in and paid through checkout, comes later, as an instance setting on top of the same screen.
- **`workspace_links` is the third table without `workspace_id`**, after `users` and `account_identities`. A link exists before its workspace and belongs to the instance. It holds nothing about a workspace or a person: no name, no address, only the link's id and its dates.
- **Each organization brings its own provider.** Its first Admin creates its workspace from their link, with an account of the instance or with their organization's provider, which the workspace then enforces, and claims their domain as under decisions 0029 and 0035. One organization's provider never opens or is offered for another's workspace.

## Alternatives

- **A signed, expiring link with no table.** No new exception, but it cannot be revoked, and nothing stops it being used twice within its 7 days without remembering that it was used, which needs a table anyway.
- **The server prints links and stores each one.** The operator could list the links still open, but the `spyria` tool would need the database or an operator API, which a cloud install does not have.
- **The link creates an empty workspace with an Admin invite.** It keeps `workspace_id` on every row, but workspaces without members would exist, which every query counting or listing workspaces, starting with the setup link's check, would have to ignore, and the invite would be the only one open to any address.
- **Keep account sign-in creating workspaces.** It suits personal use but leaves a shared instance open to anyone with a Google account, and a company's instance open to every person at its provider.

## Consequences

- Organization number two joins an instance with one command run by the operator, and no change to the install.
- A person with an account can no longer make a workspace of their own on an instance. The operator links them, or self-serve arrives.
- The gates checking `workspace_id` name `workspace_links` as an instance table next to `users` and `account_identities`.
