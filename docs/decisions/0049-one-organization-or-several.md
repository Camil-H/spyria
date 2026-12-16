# 0049. An instance serves one organization or several

Amends [decision 0048](0048-workspaces-created-by-operator-link.md) (every later workspace needs a workspace link; each organization brings its own provider) and [decision 0035](0035-domain-claims.md) (a domain belongs to at most one workspace of the instance, which a hosted offering needs but a company's own instance does not).

## Context

Decision 0048 suits an instance shared by several organizations, such as a hosted offering: the operator prints a link per organization, and each brings its own provider and claims its own domain. A company running Spyria for itself is a different case. Its people expect one place, divided into channels, projects and roles, the way Slack, Notion and Linear give a company one workspace and keep several workspaces for an enterprise layer on top. Letting such an instance hold several workspaces raises questions decision 0035 answers for separate organizations only: a claimed domain belongs to one workspace, so the company's people could not join a second one, and each workspace could enforce a different provider.

## Decision

- **The instance says which it serves.** `SPYRIA_ORGANIZATIONS` is `one` or `several`, an instance setting in `.env` or the OpenTofu variable `organizations`, never a table. `spyria setup` and `spyria setup --cloud` ask it, with the flag `--organizations`; a first setup answers `one` by default, and setting up again keeps the saved answer.
- **One organization holds one workspace.** The setup link creates it, as today. Neither a workspace link nor the setup link creates a second: the creation screen shows the usual sign-in with the reason, the server refuses the creation, including one started before, and `spyria workspace-link` refuses to print a link. Inside that workspace nothing changes: its Admins, with the permission to manage SSO, enforce their organization's provider and claim its domains in **Workspace settings › Single sign-on**, with no operator involved.
- **Several organizations** behave as decision 0048 says: each gets its workspace from a workspace link, brings its own provider and claims its own domains, which stay exclusive.
- **Changing modes.** From one to several is always allowed. From several to one, the server refuses to start while the instance holds more than one workspace, counting deleted workspaces not yet erased, since a restore brings them back. It names the setting to change.
- **An unset setting means several**, so an instance set up before this decision keeps creating workspaces from links after an upgrade. Only a setup writes `one`.

## Alternatives

- **Several workspaces sharing one organization's domain and provider.** A domain claimed by one workspace would cover the others, members could be invited to each, and every workspace would enforce the instance's sign-in app. It keeps one company in several workspaces but needs claims shared across workspaces, a provider restricted to the instance's apps, and a startup check that every workspace still agrees. Left for later, as its own layer, if companies need hard separation inside one instance.
- **The installer locks the organization's domains.** The operator would name the domains at install and the instance would enforce them. It takes domain changes away from the organization's Admins and duplicates the claims they already make in the product.
- **Default to several.** It keeps the behaviour of decision 0048, but most self-hosted installs serve one company, for whom a second workspace is a mistake to prevent rather than a feature.

## Consequences

- A company's instance cannot grow a second workspace by accident: it divides one workspace into channels, projects and roles.
- An organization that needs hard separation, such as a subsidiary or a client's data, runs an instance serving several organizations, or one instance each.
- A hosted offering sets `several` once and works as decision 0048 describes.
