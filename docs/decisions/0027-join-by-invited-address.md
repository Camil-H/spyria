# 0027. Who can join: by email domain or by invited address

Superseded by [decision 0029](0029-account-sign-in-and-workspace-sso.md): workspaces own no domain and the join-by setting is deleted; people join by invites to exact addresses on every instance.

## Context

[Decision 0012](0012-per-workspace-sso.md) ties every workspace to an email domain its Admin proves control of. That fits an organization, but not an individual or a small team without a domain of their own: their people sign in with Gmail or another consumer account, and a public domain such as `gmail.com` can never be owned by one workspace. The install path ([decision 0026](0026-published-images-one-entry-point.md)) has to serve them too.

## Decision

- An instance chooses, once, how people join its workspaces (`SPYRIA_JOIN_BY`): **by email domain** (decision 0012, unchanged) or **by invited address**. Every other part of a workspace is the same; SSO stays required.
- By invited address, a workspace owns no domain. Only an exactly invited address joins: the invitee signs in through the instance's sign-in app, the address the provider returns must equal the invited one, and the identity is then bound by issuer and subject as everywhere else. Invites open at once, with no verification link.
- By invited address, the instance has **one sign-in app** (issuer, client id and secret), chosen with the first workspace and copied to every new one. Email-first sign-in starts every address there, with no lookup by address, so the start of a sign-in says nothing about who is invited or where; nothing routes by domain. Who joins is decided only once the provider has returned the address. A workspace Admin cannot change the app in **Setup SSO**; an operator changes the client id and secret for every workspace at once, with `spyria sign-in-app` or, where no shell reaches the server such as on a cloud, with settings the server applies when it starts. Routing an invitee to an app of their own workspace would tell anyone where they are invited, and an app chosen by one workspace would let its Admin break sign-in for all.
- Through Google, consumer accounts are allowed in this setting (no `hd` check). Microsoft consumer accounts stay out: only tenant-specific Entra issuers are accepted, in both settings.
- Wherever an email decides access, Google must confirm it (`email_verified`) and a generic OIDC provider must not deny it ([decision 0042](0042-generic-oidc-trusts-an-unstated-confirmation.md)), in both settings; an unconfirmed address is refused with "Your provider did not confirm this address". Entra keeps its tenant-specific rule.
- A public email domain (Gmail, Outlook and the like) is refused as the domain of a by-email-domain workspace.
- The database refuses an email domain on a workspace joined by invited address, and a change of the setting once anyone else has joined.

## Consequences

- An individual installs Spyria with any Google account or OIDC provider and no domain, no mail, no verification step.
- This reverses decision 0012's "no shared consumer sign-in" for this setting only: access is bounded by the Admin's invites rather than by a domain.
- One setting per instance for now; mixing both, or changing it after creation, is left for later.
